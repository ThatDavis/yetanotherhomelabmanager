import type { Device, Host, Node, PingTarget } from "@prisma/client";
import { audit } from "./audit.js";
import { prisma } from "./db.js";
import { execOnHost, type OutputLine } from "./executor.js";
import { allChannels, emailEnabled, sendAlert, smtpConfigured } from "./notify.js";
import { ping } from "./ping.js";
import { credsForDevice } from "./poll.js";
import { type PveResponse, pveData, pveRequest } from "./proxmox.js";
import { loadSecret } from "./secrets.js";
import { type PollResult, pollCounters } from "./snmp.js";

// Step contract (docs/ARCHITECTURE.md §Design Principles).
// Every operation on infrastructure is a step: (ctx, params) → StepResult,
// executed via runStep so the audit entry can never be skipped.

export type StepResult = {
  ok: boolean;
  output: string; // human-readable combined stream
  data?: unknown; // structured JSON for machines — code never parses output
  durationMs: number;
};

/** Run a step with mandatory auditing. Expected failures return ok:false; bugs throw. */
export async function runStep(
  name: string,
  target: string,
  params: Record<string, unknown>,
  fn: () => Promise<Omit<StepResult, "durationMs">>,
): Promise<StepResult> {
  const start = Date.now();
  try {
    const res = await fn();
    const durationMs = Date.now() - start;
    await audit({ action: name, target, params, ok: res.ok, output: res.output, durationMs });
    return { ...res, durationMs };
  } catch (err) {
    const durationMs = Date.now() - start;
    await audit({
      action: name,
      target,
      params,
      ok: false,
      output: `threw: ${(err as Error).message}`,
      durationMs,
    });
    throw err;
  }
}

// health.check — fixed safe probe (no raw exec endpoint; principle 9).
// sh-compatible only: must run on Debian, RHEL, and busybox-ish guests.
export const HEALTH_CHECK_CMD = "uname -srm; uptime; df -h /; free -m";

export type HealthCheckData = { lines: OutputLine[]; exitCode: number | null };

export function healthCheck(host: Host): Promise<StepResult> {
  return runStep("health.check", host.alias, {}, async () => {
    const res = await execOnHost(host, HEALTH_CHECK_CMD);
    return { ok: res.ok, output: res.output, data: { lines: res.lines, exitCode: res.exitCode } };
  });
}

// node.test — connection + privilege probe against a PVE/PBS node.
// First successful connection TOFU-pins the certificate fingerprint; later
// mismatches hard-fail (2026-09-30 decision).

/** Verify a response's peer fingerprint against the node's TOFU pin. Returns an error message or null. */
function fingerprintError(node: Node, fingerprint: string): string | null {
  if (!fingerprint) return "could not read peer certificate — cannot verify server identity";
  if (node.tlsFingerprint && fingerprint !== node.tlsFingerprint) {
    return `TLS FINGERPRINT MISMATCH — pinned ${node.tlsFingerprint}, peer ${fingerprint}`;
  }
  return null;
}

/** Pin the node's certificate fingerprint if not already pinned (TOFU). */
async function pinIfNeeded(
  node: Node,
  secret: string,
): Promise<{ node: Node; pinnedNow: boolean } | { error: string }> {
  if (node.tlsFingerprint) return { node, pinnedNow: false };
  let version: PveResponse;
  try {
    version = await pveRequest(node, secret, "/api2/json/version");
  } catch (err) {
    return { error: `connection failed: ${(err as Error).message}` };
  }
  if (!version.fingerprint) {
    return { error: "could not read peer certificate — cannot verify server identity" };
  }
  await prisma.node.update({
    where: { id: node.id },
    data: { tlsFingerprint: version.fingerprint },
  });
  return { node: { ...node, tlsFingerprint: version.fingerprint }, pinnedNow: true };
}
export function nodeTest(node: Node): Promise<StepResult> {
  return runStep("node.test", node.name, { type: node.type }, async () => {
    const result = await nodeTestInner(node);
    const status = result.ok ? "up" : "down";
    await prisma.node.update({
      where: { id: node.id },
      data: { status, lastCheckedAt: new Date() },
    });
    // unknown → up on the first check is not a recovery; alert only on real transitions.
    if (node.status !== status && node.status !== "unknown") {
      await audit({
        action: "node.transition",
        target: node.name,
        ok: true,
        output: `${node.status} → ${status}`,
      });
      // Node alerts go to every enabled channel; failures audited, never thrown.
      await sendAlert(
        {
          source: "node",
          name: node.name,
          from: node.status,
          to: status,
          detail: `${node.url}\n${result.output.slice(0, 500)}`,
        },
        await allChannels(),
      );
    }
    return result;
  });
}

async function nodeTestInner(node: Node): Promise<Omit<StepResult, "durationMs">> {
  const lines: string[] = [];

  const secret = await loadSecret(`node-token-${node.id}`);
  if (!secret) return { ok: false, output: "no API token secret stored for this node" };

  let version: PveResponse;
  try {
    version = await pveRequest(node, secret, "/api2/json/version");
  } catch (err) {
    return { ok: false, output: `connection failed: ${(err as Error).message}` };
  }

  if (!version.fingerprint) {
    return {
      ok: false,
      output: "could not read peer certificate — cannot verify server identity",
    };
  }

  if (!node.tlsFingerprint) {
    await prisma.node.update({
      where: { id: node.id },
      data: { tlsFingerprint: version.fingerprint },
    });
    lines.push(`tofu: pinned certificate fingerprint ${version.fingerprint}`);
  } else if (node.tlsFingerprint !== version.fingerprint) {
    lines.push("TLS FINGERPRINT MISMATCH — refusing to trust this server");
    lines.push(`  pinned: ${node.tlsFingerprint}`);
    lines.push(`  peer:   ${version.fingerprint}`);
    lines.push("Possible MITM or reinstalled node. Unpin the fingerprint to re-trust.");
    return { ok: false, output: lines.join("\n") };
  }

  if (version.status === 401) {
    lines.push("authentication failed (401) — check token id and secret");
    return { ok: false, output: lines.join("\n") };
  }
  if (version.status !== 200) {
    lines.push(`version probe failed: HTTP ${version.status}`);
    return { ok: false, output: lines.join("\n") };
  }

  const vd = pveData(version.data);
  const versionStr =
    vd && typeof vd === "object" && "version" in vd ? String(vd.version) : "unknown";
  lines.push(`${node.type} version: ${versionStr}`);

  // Privilege probe: the cheapest listing the token must be able to do.
  const probePath = node.type === "pbs" ? "/api2/json/admin/datastore" : "/api2/json/nodes";
  const probeLabel = node.type === "pbs" ? "list datastores" : "list cluster nodes";
  const probe = await pveRequest(node, secret, probePath);
  if (probe.status === 200) {
    lines.push(`privileges ok: token can ${probeLabel}`);
    return { ok: true, output: lines.join("\n") };
  }
  if (probe.status === 403) {
    lines.push(`INSUFFICIENT PRIVILEGES (403): token cannot ${probeLabel}`);
    lines.push(
      node.type === "pbs" ? "hint: grant Datastore.Audit on /" : "hint: grant PVEAuditor on /",
    );
    return { ok: false, output: lines.join("\n") };
  }
  lines.push(`privilege probe returned HTTP ${probe.status}`);
  return { ok: false, output: lines.join("\n") };
}

// --- Inventory sync (node.sync) ---

type PveGuest = { vmid: number; name: string; status: string; type: string; node: string };

function parseGuests(data: unknown): PveGuest[] {
  if (!Array.isArray(data)) return [];
  const guests: PveGuest[] = [];
  for (const r of data) {
    if (
      r &&
      typeof r === "object" &&
      "vmid" in r &&
      typeof r.vmid === "number" &&
      "name" in r &&
      typeof r.name === "string" &&
      "status" in r &&
      typeof r.status === "string" &&
      "type" in r &&
      typeof r.type === "string" &&
      "node" in r &&
      typeof r.node === "string"
    ) {
      guests.push({ vmid: r.vmid, name: r.name, status: r.status, type: r.type, node: r.node });
    }
  }
  return guests;
}

function countArray(data: unknown): number {
  return Array.isArray(data) ? data.length : 0;
}

function latestBackupTime(data: unknown): number | null {
  if (!Array.isArray(data)) return null;
  let latest: number | null = null;
  for (const r of data) {
    if (r && typeof r === "object" && "backup-time" in r && typeof r["backup-time"] === "number") {
      if (latest === null || r["backup-time"] > latest) latest = r["backup-time"];
    }
  }
  return latest;
}

async function syncPve(node: Node, secret: string): Promise<Omit<StepResult, "durationMs">> {
  const lines: string[] = [];

  const vmRes = await pveRequest(node, secret, "/api2/json/cluster/resources?type=vm");
  const vmFpErr = fingerprintError(node, vmRes.fingerprint);
  if (vmFpErr) return { ok: false, output: vmFpErr };
  if (vmRes.status === 401) return { ok: false, output: "authentication failed (401)" };
  if (vmRes.status === 403) {
    return {
      ok: false,
      output: "INSUFFICIENT PRIVILEGES (403) listing guests — hint: grant PVEAuditor on /",
    };
  }
  if (vmRes.status !== 200)
    return { ok: false, output: `guest listing failed: HTTP ${vmRes.status}` };

  const guests = parseGuests(pveData(vmRes.data));

  // Upsert current guests; prune rows this node no longer reports.
  for (const g of guests) {
    await prisma.guest.upsert({
      where: { nodeDbId_vmid: { nodeDbId: node.id, vmid: g.vmid } },
      update: { pveNode: g.node, type: g.type, name: g.name, status: g.status },
      create: {
        nodeDbId: node.id,
        pveNode: g.node,
        vmid: g.vmid,
        type: g.type,
        name: g.name,
        status: g.status,
      },
    });
  }
  const pruned = await prisma.guest.deleteMany({
    where: { nodeDbId: node.id, vmid: { notIn: guests.map((g) => g.vmid) } },
  });

  const running = guests.filter((g) => g.status === "running").length;
  lines.push(`synced ${guests.length} guests (${running} running)`);
  if (pruned.count > 0) lines.push(`pruned ${pruned.count} stale guest rows`);

  const jobsRes = await pveRequest(node, secret, "/api2/json/cluster/backup");
  const jobsFpErr = fingerprintError(node, jobsRes.fingerprint);
  if (jobsFpErr) return { ok: false, output: jobsFpErr };
  if (jobsRes.status === 200) {
    const jobs = pveData(jobsRes.data);
    const enabled = Array.isArray(jobs)
      ? jobs.filter((j) => j && typeof j === "object" && "enabled" in j && j.enabled === 1).length
      : 0;
    lines.push(`${countArray(jobs)} backup jobs (${enabled} enabled)`);
  } else {
    lines.push(`backup job listing failed: HTTP ${jobsRes.status}`);
  }

  const storageRes = await pveRequest(node, secret, "/api2/json/cluster/resources?type=storage");
  const storageFpErr = fingerprintError(node, storageRes.fingerprint);
  if (storageFpErr) return { ok: false, output: storageFpErr };
  if (storageRes.status === 200) {
    lines.push(`${countArray(pveData(storageRes.data))} storage pools`);
  } else {
    lines.push(`storage listing failed: HTTP ${storageRes.status}`);
  }

  return {
    ok: true,
    output: lines.join("\n"),
    data: { guests: guests.length, running, pruned: pruned.count },
  };
}

async function syncPbs(node: Node, secret: string): Promise<Omit<StepResult, "durationMs">> {
  const lines: string[] = [];

  const dsRes = await pveRequest(node, secret, "/api2/json/admin/datastore");
  const dsFpErr = fingerprintError(node, dsRes.fingerprint);
  if (dsFpErr) return { ok: false, output: dsFpErr };
  if (dsRes.status === 401) return { ok: false, output: "authentication failed (401)" };
  if (dsRes.status === 403) {
    return {
      ok: false,
      output: "INSUFFICIENT PRIVILEGES (403) listing datastores — hint: grant Datastore.Audit on /",
    };
  }
  if (dsRes.status !== 200)
    return { ok: false, output: `datastore listing failed: HTTP ${dsRes.status}` };

  const stores: string[] = [];
  const raw = pveData(dsRes.data);
  if (Array.isArray(raw)) {
    for (const r of raw) {
      if (r && typeof r === "object" && "store" in r && typeof r.store === "string") {
        stores.push(r.store);
      }
    }
  }

  const summaries: { store: string; snapshots: number; latestBackup: number | null }[] = [];
  for (const store of stores) {
    const snapRes = await pveRequest(node, secret, `/api2/json/admin/datastore/${store}/snapshots`);
    const snapFpErr = fingerprintError(node, snapRes.fingerprint);
    if (snapFpErr) return { ok: false, output: snapFpErr };
    if (snapRes.status !== 200) {
      lines.push(`${store}: snapshot listing failed (HTTP ${snapRes.status})`);
      continue;
    }
    const snaps = pveData(snapRes.data);
    const summary = { store, snapshots: countArray(snaps), latestBackup: latestBackupTime(snaps) };
    summaries.push(summary);
    const latest = summary.latestBackup
      ? new Date(summary.latestBackup * 1000).toISOString()
      : "never";
    lines.push(`${store}: ${summary.snapshots} snapshots, latest ${latest}`);
  }

  return { ok: true, output: lines.join("\n") || "no datastores", data: { datastores: summaries } };
}

// node.sync — pull inventory from a PVE/PBS node. PVE guests are persisted
// (upsert + prune); PBS datastore summaries are returned live.
export function nodeSync(node: Node): Promise<StepResult> {
  return runStep("node.sync", node.name, { type: node.type }, async () => {
    const secret = await loadSecret(`node-token-${node.id}`);
    if (!secret) return { ok: false, output: "no API token secret stored for this node" };
    const pinned = await pinIfNeeded(node, secret);
    if ("error" in pinned) return { ok: false, output: pinned.error };
    node = pinned.node;
    try {
      return node.type === "pbs" ? await syncPbs(node, secret) : await syncPve(node, secret);
    } catch (err) {
      return { ok: false, output: `connection failed: ${(err as Error).message}` };
    }
  });
}

// guest.agent-ips — ask the QEMU guest agent for each VM's addresses, so
// agent-enabled guests can be registered as SSH hosts without typing IPs
// (LXC has no agent API and stays manual). Read-only probe.
type AgentInterface = {
  name?: string;
  "ip-addresses"?: { "ip-address"?: string; "ip-address-type"?: string }[];
};

export function guestAgentIps(node: Node): Promise<StepResult> {
  return runStep("guest.agent-ips", node.name, {}, async () => {
    const secret = await loadSecret(`node-token-${node.id}`);
    if (!secret) return { ok: false, output: "no API token secret stored for this node" };
    const guests = await prisma.guest.findMany({
      where: { nodeDbId: node.id, type: "qemu" },
      orderBy: { vmid: "asc" },
    });
    if (guests.length === 0) {
      return { ok: true, output: "no qemu guests on this node", data: { guests: [] } };
    }

    const found: { vmid: number; name: string; addresses: string[] }[] = [];
    const lines: string[] = [];
    for (const g of guests) {
      const res = await pveRequest(
        node,
        secret,
        `/api2/json/nodes/${g.pveNode}/qemu/${g.vmid}/agent/network-get-interfaces`,
      );
      const fpErr = fingerprintError(node, res.fingerprint);
      if (fpErr) return { ok: false, output: fpErr };
      if (res.status !== 200) {
        lines.push(`${g.name}: agent not reachable (HTTP ${res.status})`);
        continue;
      }
      const raw = pveData(res.data);
      const ifaces: AgentInterface[] =
        raw && typeof raw === "object" && "result" in raw && Array.isArray(raw.result)
          ? raw.result
          : [];
      const addresses: string[] = [];
      for (const iface of ifaces) {
        for (const a of iface["ip-addresses"] ?? []) {
          const ip = a["ip-address"];
          if (!ip || a["ip-address-type"] !== "ipv4") continue;
          if (ip.startsWith("127.") || ip.startsWith("169.254.")) continue;
          addresses.push(ip);
        }
      }
      if (addresses.length > 0) {
        found.push({ vmid: g.vmid, name: g.name, addresses });
        lines.push(`${g.name} (${g.vmid}): ${addresses.join(", ")}`);
      } else {
        lines.push(`${g.name} (${g.vmid}): agent up, no usable ipv4`);
      }
    }
    return {
      ok: true,
      output: lines.join("\n") || "no agent-enabled guests",
      data: { guests: found },
    };
  });
}

// ping.check — one probe against a PingTarget with the alertAfter state machine.
// Down after `alertAfter` consecutive failures; up on first success.
// State transitions are audited as ping.transition (notifications land in M2.3).
export function pingCheck(target: PingTarget): Promise<StepResult> {
  return runStep("ping.check", target.name, { host: target.host }, async () => {
    // A delete can land any time before the writes below; P2003 (result FK) or
    // P2025 (update on missing row) means "deleted mid-check" — not an error.
    const current = await prisma.pingTarget.findUnique({ where: { id: target.id } });
    if (!current) return { ok: true, output: "target deleted before check ran" };
    target = current;

    const res = await ping(target.host);

    let status = target.status;
    let failures = target.consecutiveFailures;
    if (res.ok) {
      failures = 0;
      if (status !== "up") status = "up";
    } else {
      failures += 1;
      if (failures >= target.alertAfter) status = "down";
    }
    const transitioned = status !== target.status;

    try {
      await prisma.checkResult.create({
        data: { targetId: target.id, ok: res.ok, latencyMs: res.latencyMs, error: res.error },
      });
      await prisma.pingTarget.update({
        where: { id: target.id },
        data: {
          status,
          consecutiveFailures: failures,
          lastLatencyMs: res.latencyMs,
          lastCheckedAt: new Date(),
        },
      });
    } catch {
      return { ok: true, output: "target deleted mid-check" };
    }

    const output = res.ok
      ? `${target.host}: ok${res.latencyMs !== null ? ` (${res.latencyMs}ms)` : ""}`
      : `${target.host}: FAIL (${failures}/${target.alertAfter}) ${res.error}`;

    if (transitioned) {
      await audit({
        action: "ping.transition",
        target: target.name,
        ok: true,
        output: `${target.status} → ${status}`,
      });
      // unknown → up on the first check is not a recovery; alert only on real transitions.
      if (target.notify && target.status !== "unknown") {
        // Per-target channel pick; send failures are audited, never thrown.
        const webhooks = await prisma.webhook.findMany({
          where: { targets: { some: { id: target.id } }, enabled: true },
        });
        await sendAlert(
          { source: "target", name: target.name, from: target.status, to: status, detail: output },
          { email: target.notifyEmail && smtpConfigured() && (await emailEnabled()), webhooks },
        );
      }
    }

    return {
      ok: res.ok,
      output,
      data: { status, consecutiveFailures: failures, transitioned },
    };
  });
}

// NOC.2: one 60s poll of a device's interface counters + oper status.
// State machine mirrors pingCheck (unknown|up|down, alertAfter consecutive
// failures); interface up→down alerts fire only for monitored interfaces,
// on the device's channels. A delete or re-identify can land mid-poll —
// P2003/P2025 mean "gone", not an error.
export function devicePoll(device: Device): Promise<StepResult> {
  return runStep("device.poll", device.name, { address: device.address }, async () => {
    const current = await prisma.device.findUnique({
      where: { id: device.id },
      include: { interfaces: true },
    });
    if (!current) return { ok: true, output: "device deleted before poll ran" };
    device = current;
    const ifaces = current.interfaces;

    const conn = await credsForDevice(device.id);
    if (!conn) return { ok: false, output: "device profile credentials unreadable" };

    // Failure = expected (device down/unreachable) → ok:false, never throw;
    // mirrors pingCheck. A throw from here is a bug.
    let poll: PollResult | null = null;
    let error = "";
    try {
      poll = await pollCounters(conn.address, conn.port, conn.creds);
    } catch (err) {
      error = (err as Error).message;
    }

    let status = device.status;
    let failures = device.consecutiveFailures;
    if (poll) {
      failures = 0;
      if (status !== "up") status = "up";
    } else {
      failures += 1;
      if (failures >= device.alertAfter) status = "down";
    }
    const transitioned = status !== device.status;

    if (!poll) {
      try {
        await prisma.device.update({
          where: { id: device.id },
          data: { status, consecutiveFailures: failures },
        });
      } catch {
        return { ok: true, output: "device deleted mid-poll" };
      }
      const output = `${conn.address}: FAIL (${failures}/${device.alertAfter}) ${error}`;
      if (transitioned) await deviceTransition(device, status, output);
      return {
        ok: false,
        output,
        data: { status, consecutiveFailures: failures, transitioned },
      };
    }
    const res = poll;

    const now = new Date();
    try {
      await prisma.interfaceSample.createMany({
        data: res.counters
          .filter((c) => c.inOctets !== null && c.outOctets !== null)
          .map((c) => {
            const iface = ifaces.find((i) => i.ifIndex === c.ifIndex);
            return {
              interfaceId: iface?.id ?? "",
              at: now,
              inOctets: c.inOctets as bigint,
              outOctets: c.outOctets as bigint,
              operStatus: c.operStatus,
              bits: res.bits,
            };
          })
          .filter((r) => r.interfaceId !== ""),
      });
      // operStatus transitions on known interfaces (samples for unknown
      // ifIndexes are dropped — identify owns the interface roster).
      for (const c of res.counters) {
        const iface = ifaces.find((i) => i.ifIndex === c.ifIndex);
        if (!iface || !c.operStatus || c.operStatus === iface.operStatus) continue;
        await prisma.deviceInterface.update({
          where: { id: iface.id },
          data: { operStatus: c.operStatus },
        });
        if (iface.monitored && (c.operStatus === "up" || c.operStatus === "down")) {
          await audit({
            action: "device.interface-transition",
            target: `${device.name} ${iface.name}`,
            ok: true,
            output: `${iface.operStatus || "unknown"} → ${c.operStatus}`,
          });
          const webhooks = await prisma.webhook.findMany({
            where: { devices: { some: { id: device.id } }, enabled: true },
          });
          await sendAlert(
            {
              source: "interface",
              name: `${device.name} ${iface.name}`,
              from: iface.operStatus || "unknown",
              to: c.operStatus,
              detail: `interface ${iface.name} (${iface.alias || iface.descr || "no alias"})`,
            },
            { email: device.notifyEmail && smtpConfigured() && (await emailEnabled()), webhooks },
          );
        }
      }
      await prisma.device.update({
        where: { id: device.id },
        data: { status, consecutiveFailures: failures, lastSeenAt: now },
      });
    } catch {
      return { ok: true, output: "device or interfaces changed mid-poll" };
    }

    const output = `${conn.address}: ${res.counters.length} interfaces (${res.bits}-bit counters)`;

    if (transitioned) await deviceTransition(device, status, output);

    return {
      ok: true,
      output,
      data: { status, consecutiveFailures: failures, transitioned, bits: res.bits },
    };
  });
}

// Device up/down transition: audit + notify on the device's channels.
// unknown → up on the first poll is not a recovery; alert only on real transitions.
async function deviceTransition(device: Device, status: string, detail: string): Promise<void> {
  await audit({
    action: "device.transition",
    target: device.name,
    ok: true,
    output: `${device.status} → ${status}`,
  });
  if (!device.notify || device.status === "unknown") return;
  const webhooks = await prisma.webhook.findMany({
    where: { devices: { some: { id: device.id } }, enabled: true },
  });
  await sendAlert(
    { source: "device", name: device.name, from: device.status, to: status, detail },
    { email: device.notifyEmail && smtpConfigured() && (await emailEnabled()), webhooks },
  );
}
