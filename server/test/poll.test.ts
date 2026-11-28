import "./env.js";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, test } from "vitest";
import { buildServer } from "../src/app.js";
import { prisma } from "../src/db.js";
import { bucketFloor, counterDelta, ratesFromSamples, rollupAndPrune } from "../src/poll.js";
import { type Session, setSessionFactoryForTest, type Varbind } from "../src/snmp.js";
import { devicePoll } from "../src/steps.js";

const app = buildServer({ spaDir: "/nonexistent", auth: false });
const PREFIX = "test-poll-";

// Column OIDs under test (mirror src/snmp.ts POLL_COL).
const HC_IN = "1.3.6.1.2.1.31.1.1.1.10";
const HC_OUT = "1.3.6.1.2.1.31.1.1.1.16";
const IN32 = "1.3.6.1.2.1.2.2.1.10";
const OUT32 = "1.3.6.1.2.1.2.2.1.16";
const OPER = "1.3.6.1.2.1.2.2.1.8";

const counter64 = (n: bigint): Buffer => {
  const hex = n.toString(16).padStart(16, "0");
  return Buffer.from(hex, "hex");
};

type PollOpts = { fail?: boolean; bits?: 32 | 64; oper2?: number };

// Two interfaces: if1 up, if2 per opts (default down).
function pollSession(opts: PollOpts = {}): Session {
  return {
    get: (_oids, cb) => (opts.fail ? cb(new Error("Request timed out")) : cb(null, [])),
    subtree: (oid, cb) => {
      if (opts.fail) return cb(new Error("Request timed out"));
      if (oid === HC_IN || oid === HC_OUT) {
        if (opts.bits === 32) return cb(null, []); // no HC columns → 32-bit fallback
        const base = oid === HC_IN ? 100000n : 200000n;
        const vbs: Varbind[] = [1, 2].map((i) => ({
          oid: `${oid}.${i}`,
          type: 70,
          value: counter64(base + BigInt(i)),
        }));
        return cb(null, vbs);
      }
      if (oid === IN32 || oid === OUT32) {
        const base = oid === IN32 ? 5000 : 6000;
        const vbs: Varbind[] = [1, 2].map((i) => ({
          oid: `${oid}.${i}`,
          type: 65,
          value: base + i,
        }));
        return cb(null, vbs);
      }
      if (oid === OPER) {
        const vbs: Varbind[] = [
          { oid: `${oid}.1`, type: 2, value: 1 },
          { oid: `${oid}.2`, type: 2, value: opts.oper2 ?? 2 },
        ];
        return cb(null, vbs);
      }
      cb(null, []);
    },
    close: () => {},
  };
}

async function makeDevice(alertAfter = 3): Promise<string> {
  const p = await app.inject({
    method: "POST",
    url: "/api/snmp-profiles",
    payload: {
      name: `${PREFIX}profile-${Date.now()}`,
      version: "v2c",
      creds: { version: "v2c", community: "notpublic" },
    },
  });
  const profileId = p.json().id as string;
  const d = await app.inject({
    method: "POST",
    url: "/api/devices",
    payload: { name: `${PREFIX}sw-${Date.now()}`, address: "192.0.2.100", profileId },
  });
  const deviceId = d.json().id as string;
  await prisma.deviceInterface.createMany({
    data: [
      { deviceId, ifIndex: 1, name: "port1", operStatus: "up", monitored: false },
      { deviceId, ifIndex: 2, name: "port2", operStatus: "up", monitored: true },
    ],
  });
  await prisma.device.update({ where: { id: deviceId }, data: { alertAfter } });
  return deviceId;
}

// Webhook capture server (same pattern as notify.test.ts).
let capture: http.Server;
const captured: { body: Record<string, unknown> }[] = [];

beforeAll(async () => {
  capture = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      captured.push({ body: JSON.parse(Buffer.concat(chunks).toString()) });
      res.writeHead(200).end();
    });
  });
  await new Promise<void>((resolve) => capture.listen(0, "127.0.0.1", resolve));
});

afterAll(async () => {
  setSessionFactoryForTest(null);
  await prisma.interfaceSample.deleteMany({
    where: { interface: { device: { name: { startsWith: PREFIX } } } },
  });
  await prisma.deviceInterface.deleteMany({ where: { device: { name: { startsWith: PREFIX } } } });
  await prisma.webhook.deleteMany({ where: { name: { startsWith: PREFIX } } });
  await prisma.device.deleteMany({ where: { name: { startsWith: PREFIX } } });
  await prisma.snmpProfile.deleteMany({ where: { name: { startsWith: PREFIX } } });
  await prisma.secret.deleteMany({ where: { id: { startsWith: "snmp-profile-" } } });
  await prisma.auditEntry.deleteMany({ where: { target: { startsWith: PREFIX } } });
  const { promise, resolve } = Promise.withResolvers<void>();
  capture.close(resolve);
  await promise;
  await app.close();
});

test("counterDelta: normal, reset, and 32-bit wrap cases", () => {
  expect(counterDelta(100n, 300n, 64)).toBe(200n);
  expect(counterDelta(100n, 100n, 64)).toBe(0n);
  // counter reset (reboot) — negative delta, no wrap for 64-bit
  expect(counterDelta(500n, 10n, 64)).toBeNull();
  // 32-bit wrap near the top of the range
  expect(counterDelta((1n << 32n) - 100n, 50n, 32)).toBe(150n);
  // 32-bit "negative" far from the top is a reset, not a wrap
  expect(counterDelta(1000n, 50n, 32)).toBeNull();
});

test("ratesFromSamples: rates per interval, reset interval is null", () => {
  const t0 = Date.UTC(2026, 10, 28, 12, 0, 0);
  const samples = [0n, 1200n, 2400n, 100n, 1300n].map((n, i) => ({
    at: new Date(t0 + i * 60_000),
    inOctets: n,
    outOctets: n,
    bits: 64,
  }));
  const rates = ratesFromSamples(samples);
  expect(rates).toHaveLength(4);
  expect(rates[0].inBps).toBe(160); // 1200B / 60s × 8
  expect(rates[1].inBps).toBe(160);
  expect(rates[2].inBps).toBeNull(); // reset — gap, not spike
  expect(rates[3].inBps).toBe(160);
});

test("rollupAndPrune: raw→5m→1h buckets, prune, idempotent re-run", async () => {
  const deviceId = await makeDevice();
  const iface = await prisma.deviceInterface.findFirstOrThrow({
    where: { deviceId, ifIndex: 1 },
  });
  // 5 samples 60s apart in one completed 5m bucket ~3h ago, with a counter
  // reset at sample 3 (see ratesFromSamples fixture: avgs 160/80 bps).
  const base = bucketFloor(new Date(Date.now() - 3 * 60 * 60_000), 5);
  const counters = [0n, 1200n, 2400n, 100n, 1300n];
  await prisma.interfaceSample.createMany({
    data: counters.map((n, i) => ({
      interfaceId: iface.id,
      at: new Date(base.getTime() + i * 60_000),
      inOctets: n,
      outOctets: n / 2n,
      operStatus: "up",
      bits: 64,
    })),
  });
  // one ancient sample → pruned by the 48h raw retention
  await prisma.interfaceSample.create({
    data: {
      interfaceId: iface.id,
      at: new Date(Date.now() - 49 * 60 * 60_000),
      inOctets: 0n,
      outOctets: 0n,
      operStatus: "up",
      bits: 64,
    },
  });

  await rollupAndPrune();

  const fiveMin = await prisma.interfaceRateBucket.findMany({
    where: { interfaceId: iface.id, tierMin: 5 },
  });
  expect(fiveMin).toHaveLength(1);
  expect(fiveMin[0].bucketAt.getTime()).toBe(base.getTime());
  expect(fiveMin[0].avgInBps).toBe(160); // reset interval excluded
  expect(fiveMin[0].avgOutBps).toBe(80);

  const oneHour = await prisma.interfaceRateBucket.findMany({
    where: { interfaceId: iface.id, tierMin: 60 },
  });
  expect(oneHour).toHaveLength(1);
  expect(oneHour[0].avgInBps).toBe(160); // mean of the single 5m bucket

  // idempotent: a second run creates no duplicates
  await rollupAndPrune();
  const after = await prisma.interfaceRateBucket.findMany({
    where: { interfaceId: iface.id },
  });
  expect(after).toHaveLength(2);

  // raw: the 49h-old sample is pruned, the 3h-old five remain
  const raw = await prisma.interfaceSample.findMany({ where: { interfaceId: iface.id } });
  expect(raw).toHaveLength(5);
});

test("device PUT updates alert settings and replaces webhook selection", async () => {
  const deviceId = await makeDevice();
  const hook1 = await prisma.webhook.create({
    data: { name: `${PREFIX}sel1`, url: "http://127.0.0.1:1/a", enabled: true },
  });
  const hook2 = await prisma.webhook.create({
    data: { name: `${PREFIX}sel2`, url: "http://127.0.0.1:1/b", enabled: true },
  });
  const res = await app.inject({
    method: "PUT",
    url: `/api/devices/${deviceId}`,
    payload: { notify: true, notifyEmail: true, alertAfter: 5, webhookIds: [hook1.id, hook2.id] },
  });
  expect(res.statusCode).toBe(200);
  const device = await prisma.device.findUniqueOrThrow({
    where: { id: deviceId },
    include: { webhooks: true },
  });
  expect(device.notify).toBe(true);
  expect(device.alertAfter).toBe(5);
  expect(device.webhooks.map((w) => w.id).sort()).toEqual([hook1.id, hook2.id].sort());

  // PUT without webhookIds must NOT wipe the selection (zod .partial() regression class)
  const res2 = await app.inject({
    method: "PUT",
    url: `/api/devices/${deviceId}`,
    payload: { notify: false },
  });
  expect(res2.statusCode).toBe(200);
  const after = await prisma.device.findUniqueOrThrow({
    where: { id: deviceId },
    include: { webhooks: true },
  });
  expect(after.webhooks).toHaveLength(2);
});

test("interface PATCH toggles monitored and audits", async () => {
  const deviceId = await makeDevice();
  const iface = await prisma.deviceInterface.findFirstOrThrow({
    where: { deviceId, ifIndex: 1 },
  });
  const res = await app.inject({
    method: "PATCH",
    url: `/api/devices/${deviceId}/interfaces/${iface.id}`,
    payload: { monitored: true },
  });
  expect(res.statusCode).toBe(200);
  const after = await prisma.deviceInterface.findUniqueOrThrow({ where: { id: iface.id } });
  expect(after.monitored).toBe(true);
  const auditRow = await prisma.auditEntry.findFirst({
    where: { action: "device.interface-update", target: { startsWith: PREFIX } },
  });
  expect(auditRow).not.toBeNull();
});

test("rates endpoint: 24h from samples, 7d from buckets, bad range 400", async () => {
  const deviceId = await makeDevice();
  const iface = await prisma.deviceInterface.findFirstOrThrow({
    where: { deviceId, ifIndex: 1 },
  });
  // two samples 60s apart in the last hour → one 160bps rate point
  await prisma.interfaceSample.createMany({
    data: [0n, 1200n].map((n, i) => ({
      interfaceId: iface.id,
      at: new Date(Date.now() - 120_000 + i * 60_000),
      inOctets: n,
      outOctets: n,
      operStatus: "up",
      bits: 64,
    })),
  });
  await prisma.interfaceRateBucket.create({
    data: {
      interfaceId: iface.id,
      tierMin: 5,
      bucketAt: new Date(Date.now() - 2 * 24 * 60 * 60_000),
      avgInBps: 100,
      avgOutBps: 50,
    },
  });

  const raw = await app.inject({
    method: "GET",
    url: `/api/devices/${deviceId}/interfaces/${iface.id}/rates?range=24h`,
  });
  expect(raw.statusCode).toBe(200);
  expect(raw.json().granularity).toBe("1m");
  expect(raw.json().points).toHaveLength(1);
  expect(raw.json().points[0].inBps).toBe(160);

  const rolled = await app.inject({
    method: "GET",
    url: `/api/devices/${deviceId}/interfaces/${iface.id}/rates?range=7d`,
  });
  expect(rolled.json().granularity).toBe("5m");
  expect(rolled.json().points).toHaveLength(1);
  expect(rolled.json().points[0].inBps).toBe(100);

  const bad = await app.inject({
    method: "GET",
    url: `/api/devices/${deviceId}/interfaces/${iface.id}/rates?range=bogus`,
  });
  expect(bad.statusCode).toBe(400);
});

test("devicePoll persists HC samples, marks device up, updates operStatus", async () => {
  const deviceId = await makeDevice();
  setSessionFactoryForTest(() => pollSession());
  const device = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
  const res = await devicePoll(device);
  expect(res.ok).toBe(true);

  const samples = await prisma.interfaceSample.findMany({
    where: { interface: { deviceId } },
    orderBy: { interface: { ifIndex: "asc" } },
  });
  expect(samples).toHaveLength(2);
  expect(samples[0].bits).toBe(64);
  expect(samples[0].inOctets).toBe(100001n);
  expect(samples[1].outOctets).toBe(200002n);

  const if2 = await prisma.deviceInterface.findFirstOrThrow({
    where: { deviceId, ifIndex: 2 },
  });
  expect(if2.operStatus).toBe("down");

  const after = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
  expect(after.status).toBe("up");
  expect(after.consecutiveFailures).toBe(0);
  expect(after.lastSeenAt).not.toBeNull();
});

test("devicePoll falls back to 32-bit counters when HC columns are empty", async () => {
  const deviceId = await makeDevice();
  setSessionFactoryForTest(() => pollSession({ bits: 32 }));
  const device = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
  const res = await devicePoll(device);
  expect(res.ok).toBe(true);

  const sample = await prisma.interfaceSample.findFirstOrThrow({
    where: { interface: { deviceId, ifIndex: 1 } },
  });
  expect(sample.bits).toBe(32);
  expect(sample.inOctets).toBe(5001n);
  expect(sample.outOctets).toBe(6001n);
});

test("device down after alertAfter failures alerts via device webhook", async () => {
  captured.length = 0;
  const deviceId = await makeDevice(2);
  await prisma.webhook.create({
    data: {
      name: `${PREFIX}hook`,
      url: `http://127.0.0.1:${(capture.address() as AddressInfo).port}/hook`,
      enabled: true,
      devices: { connect: { id: deviceId } },
    },
  });
  await prisma.device.update({ where: { id: deviceId }, data: { notify: true } });

  // one success first — unknown → up is not a recovery and never alerts.
  // oper2=1 keeps both interfaces up so no interface alert muddies the capture.
  setSessionFactoryForTest(() => pollSession({ oper2: 1 }));
  let device = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
  await devicePoll(device);
  expect(captured).toHaveLength(0);

  // two failures → down + alert
  setSessionFactoryForTest(() => pollSession({ fail: true }));
  await devicePoll(device);
  device = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
  expect(device.status).toBe("up"); // below alertAfter: no transition
  expect(device.consecutiveFailures).toBe(1);
  await devicePoll(device);
  device = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
  expect(device.status).toBe("down");
  expect(captured.length).toBe(1);
  expect(captured[0].body.source).toBe("device");
  expect(captured[0].body.to).toBe("down");

  const transition = await prisma.auditEntry.findFirst({
    where: { action: "device.transition", target: { startsWith: PREFIX } },
  });
  expect(transition).not.toBeNull();
});

test("monitored interface up→down alerts; unmonitored does not", async () => {
  captured.length = 0;
  const deviceId = await makeDevice();
  await prisma.webhook.create({
    data: {
      name: `${PREFIX}hook2`,
      url: `http://127.0.0.1:${(capture.address() as AddressInfo).port}/hook`,
      enabled: true,
      devices: { connect: { id: deviceId } },
    },
  });

  // if2 (monitored) goes down
  setSessionFactoryForTest(() => pollSession({ oper2: 2 }));
  const device = await prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
  await devicePoll(device);
  expect(captured.length).toBe(1);
  expect(captured[0].body.source).toBe("interface");
  expect(captured[0].body.name).toContain("port2");
  expect(captured[0].body.to).toBe("down");

  const auditRow = await prisma.auditEntry.findFirst({
    where: { action: "device.interface-transition", target: { startsWith: PREFIX } },
  });
  expect(auditRow).not.toBeNull();

  // if1 (unmonitored) flapping produces nothing further
  captured.length = 0;
  setSessionFactoryForTest(() => pollSession({ oper2: 2 }));
  await devicePoll(device); // if2 down→down: no transition; if1 steady up
  expect(captured).toHaveLength(0);
});
