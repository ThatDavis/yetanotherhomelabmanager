import snmp from "net-snmp";

// NOC.1: SNMP client wrapper. All network access goes through openSession so
// tests can substitute a fake (same pattern as the executor/SSH seam).
// net-snmp notes: v3 DES privacy breaks on Node ≥17 OpenSSL 3 — profiles
// should use AES. Sessions are short-lived: one per identify/test call.

export type SnmpCreds =
  | { version: "v2c"; community: string }
  | {
      version: "v3";
      user: string;
      authProto: "md5" | "sha" | "sha256" | "sha512";
      authKey: string;
      privProto: "aes" | "aes256";
      privKey: string;
    };

export type Session = {
  get: (oids: string[], cb: (err: Error | null, varbinds?: Varbind[]) => void) => void;
  subtree: (oid: string, cb: (err: Error | null, varbinds?: Varbind[]) => void) => void;
  close: () => void;
};
export type Varbind = { oid: string; type: number; value: unknown };

// Test seam: null restores the real net-snmp sessions.
let sessionFactory: ((address: string, port: number, creds: SnmpCreds) => Session) | null = null;
export function setSessionFactoryForTest(f: typeof sessionFactory): void {
  sessionFactory = f;
}

// Minimal structural shape of a net-snmp session (v2c or v3).
type RawSession = {
  get: (oids: string[], cb: (err: Error | null, varbinds?: unknown[]) => void) => void;
  subtree: (
    oid: string,
    feedCb: (vbs: unknown[]) => unknown,
    doneCb: (err: Error | null) => void,
  ) => void;
  close: () => void;
};

// Adapt net-snmp's feed/done-callback subtree to a single-completion shape.
// Exported for tests. The feed callback MUST return void: a truthy return
// signals net-snmp to STOP the walk (found on real hardware — a USW-Pro-24-PoE
// with 53 interfaces was truncated to one 20-row batch, first column only).
export function adaptRawSession(raw: RawSession): Session {
  return {
    get: (oids, cb) => {
      raw.get(oids, (err, varbinds) => cb(err, (varbinds ?? []) as Varbind[]));
    },
    subtree: (oid, cb) => {
      const acc: Varbind[] = [];
      raw.subtree(
        oid,
        (vbs) => {
          acc.push(...(vbs as Varbind[]));
        },
        (err) => cb(err, acc),
      );
    },
    close: () => raw.close(),
  };
}

function openSession(address: string, port: number, creds: SnmpCreds): Session {
  if (sessionFactory) return sessionFactory(address, port, creds);
  const opts = { port, timeout: 5000, retries: 1 };
  const raw: RawSession =
    creds.version === "v2c"
      ? // version defaults to v1 — pin v2c explicitly (found by wire test)
        snmp.createSession(address, creds.community, { ...opts, version: snmp.Version2c })
      : snmp.createV3Session(
          address,
          {
            name: creds.user,
            level: snmp.SecurityLevel.authPriv,
            authProtocol: {
              md5: snmp.AuthProtocols.md5,
              sha: snmp.AuthProtocols.sha,
              sha256: snmp.AuthProtocols.sha256,
              sha512: snmp.AuthProtocols.sha512,
            }[creds.authProto],
            authKey: creds.authKey,
            privProtocol: { aes: snmp.PrivProtocols.aes, aes256: snmp.PrivProtocols.aes256r }[
              creds.privProto
            ],
            privKey: creds.privKey,
          },
          opts,
        );
  return adaptRawSession(raw);
}

function get(session: Session, oids: string[]): Promise<Varbind[]> {
  const { promise, resolve, reject } = Promise.withResolvers<Varbind[]>();
  session.get(oids, (err, varbinds) => (err ? reject(err) : resolve(varbinds ?? [])));
  return promise;
}

function subtree(session: Session, oid: string): Promise<Varbind[]> {
  const { promise, resolve, reject } = Promise.withResolvers<Varbind[]>();
  session.subtree(oid, (err, varbinds) => (err ? reject(err) : resolve(varbinds ?? [])));
  return promise;
}

const valueText = (v: Varbind | undefined): string => {
  if (!v || v.value === undefined || v.value === null) return "";
  if (Buffer.isBuffer(v.value)) return v.value.toString();
  return String(v.value);
};

const valueMac = (v: Varbind | undefined): string => {
  if (!v || !Buffer.isBuffer(v.value) || v.value.length !== 6) return "";
  return [...v.value].map((b) => b.toString(16).padStart(2, "0")).join(":");
};

// IANA private enterprise numbers for the stated targets + common homelab
// vendors. sysObjectID = 1.3.6.1.4.1.<enterprise>...
const ENTERPRISE_VENDOR: Record<string, string> = {
  "9": "cisco",
  "2636": "juniper",
  "4526": "netgear",
  "6574": "synology",
  "8072": "net-snmp (linux/bsd)", // OPNsense/pfSense report via net-snmpd
  "11863": "tp-link",
  "12325": "freebsd",
  "14988": "mikrotik",
  "41112": "ubiquiti",
};

export function vendorFromSysObjectId(sysObjectId: string): string {
  const m = /^1\.3\.6\.1\.4\.1\.(\d+)/.exec(sysObjectId);
  return (m?.[1] && ENTERPRISE_VENDOR[m[1]]) || "";
}

// Some boxes report the silicon platform's enterprise OID, not the vendor's:
// UniFi switches report Broadcom FASTPATH (4413), e.g. sysDescr
// "USW-Pro-24-PoE, 7.6.11.17272, Linux 3.6.5". Refine from sysDescr.
const SYSDESCR_VENDOR: [RegExp, string][] = [[/^(USW|USG|UDM|UXG|UCK|UniFi)/i, "ubiquiti"]];

export function vendorFromSysDescr(sysDescr: string): string {
  for (const [re, vendor] of SYSDESCR_VENDOR) if (re.test(sysDescr)) return vendor;
  return "";
}

export type IfaceInfo = {
  ifIndex: number;
  name: string;
  descr: string;
  alias: string;
  speedBps: bigint;
  mac: string;
  operStatus: string;
};

export type DeviceIdentity = {
  sysDescr: string;
  sysObjectId: string;
  sysName: string;
  sysUpTime: string;
  vendor: string;
  interfaces: IfaceInfo[];
};

const OID = {
  sysDescr: "1.3.6.1.2.1.1.1.0",
  sysObjectId: "1.3.6.1.2.1.1.2.0",
  sysUpTime: "1.3.6.1.2.1.1.3.0",
  sysName: "1.3.6.1.2.1.1.5.0",
  ifTable: "1.3.6.1.2.1.2.2.1",
  ifXTable: "1.3.6.1.2.1.31.1.1.1",
} as const;

const OPER_STATUS: Record<string, string> = {
  "1": "up",
  "2": "down",
  "3": "testing",
  "4": "unknown",
  "5": "dormant",
  "6": "notPresent",
  "7": "lowerLayerDown",
};

/** sys* OIDs + interface tables, one session. Throws on timeout/unreachable. */
export async function identify(
  address: string,
  port: number,
  creds: SnmpCreds,
): Promise<DeviceIdentity> {
  const session = openSession(address, port, creds);
  try {
    const sysVbs = await get(session, [OID.sysDescr, OID.sysObjectId, OID.sysUpTime, OID.sysName]);
    const byOid = new Map(sysVbs.map((v) => [v.oid, v]));
    const sysObjectId = valueText(byOid.get(OID.sysObjectId));

    // Interface tables are best-effort: a device that answers system but not
    // interfaces is still identified (subtree failures degrade to []).
    const ifEntries = new Map<number, IfaceInfo>();
    const ensure = (idx: number): IfaceInfo => {
      let e = ifEntries.get(idx);
      if (!e) {
        e = { ifIndex: idx, name: "", descr: "", alias: "", speedBps: 0n, mac: "", operStatus: "" };
        ifEntries.set(idx, e);
      }
      return e;
    };
    try {
      for (const v of await subtree(session, OID.ifTable)) {
        const suffix = v.oid.slice(OID.ifTable.length + 1);
        const dot = suffix.indexOf(".");
        if (dot < 0) continue;
        const col = suffix.slice(0, dot);
        const idx = Number(suffix.slice(dot + 1));
        if (!Number.isInteger(idx)) continue;
        const e = ensure(idx);
        if (col === "2")
          e.descr = valueText(v); // ifDescr
        else if (col === "5" && e.speedBps === 0n)
          e.speedBps = BigInt(valueText(v) || "0"); // ifSpeed
        else if (col === "6")
          e.mac = valueMac(v); // ifPhysAddress
        else if (col === "8") e.operStatus = OPER_STATUS[valueText(v)] ?? valueText(v); // ifOperStatus
      }
    } catch {
      // no ifTable — rare, degrade
    }
    try {
      for (const v of await subtree(session, OID.ifXTable)) {
        const suffix = v.oid.slice(OID.ifXTable.length + 1);
        const dot = suffix.indexOf(".");
        if (dot < 0) continue;
        const col = suffix.slice(0, dot);
        const idx = Number(suffix.slice(dot + 1));
        if (!Number.isInteger(idx)) continue;
        const e = ensure(idx);
        if (col === "1")
          e.name = valueText(v); // ifName
        else if (col === "15")
          e.speedBps = BigInt(valueText(v) || "0") * 1_000_000n; // ifHighSpeed (Mbps)
        else if (col === "18") e.alias = valueText(v); // ifAlias
      }
    } catch {
      // v1-only or locked-down agents may lack ifXTable — degrade
    }
    for (const e of ifEntries.values()) if (!e.name) e.name = e.descr;

    const sysDescr = valueText(byOid.get(OID.sysDescr));
    return {
      sysDescr,
      sysObjectId,
      sysName: valueText(byOid.get(OID.sysName)),
      sysUpTime: valueText(byOid.get(OID.sysUpTime)),
      vendor: vendorFromSysObjectId(sysObjectId) || vendorFromSysDescr(sysDescr),
      interfaces: [...ifEntries.values()].sort((a, b) => a.ifIndex - b.ifIndex),
    };
  } finally {
    session.close();
  }
}

// NOC.2 polling columns. Column-scoped walks (~N varbinds each) instead of
// full-table walks (~18 columns × N) — a 53-port switch polls in 3 round
// trips instead of ~950 varbinds.
const POLL_COL = {
  hcIn: "1.3.6.1.2.1.31.1.1.1.10", // ifHCInOctets (Counter64)
  hcOut: "1.3.6.1.2.1.31.1.1.1.16", // ifHCOutOctets (Counter64)
  in32: "1.3.6.1.2.1.2.2.1.10", // ifInOctets (Counter32)
  out32: "1.3.6.1.2.1.2.2.1.16", // ifOutOctets (Counter32)
  operStatus: "1.3.6.1.2.1.2.2.1.8", // ifOperStatus
} as const;

export type IfaceCounters = {
  ifIndex: number;
  inOctets: bigint | null; // null = agent serves no counter for this row
  outOctets: bigint | null;
  operStatus: string;
};

// Counter/Gauge come back as number; Counter64 as a BER big-endian Buffer
// (may carry a 0x00 sign-guard prefix — hex parsing handles any length).
const valueCounter = (v: Varbind | undefined): bigint | null => {
  if (!v || v.value === undefined || v.value === null) return null;
  if (Buffer.isBuffer(v.value))
    return v.value.length === 0 ? null : BigInt(`0x${v.value.toString("hex")}`);
  const n = Number(v.value);
  return Number.isFinite(n) && n >= 0 ? BigInt(Math.trunc(n)) : null;
};

async function counterColumn(session: Session, colOid: string): Promise<Map<number, bigint>> {
  const map = new Map<number, bigint>();
  for (const v of await subtree(session, colOid)) {
    const idx = Number(v.oid.slice(colOid.length + 1));
    const n = valueCounter(v);
    if (Number.isInteger(idx) && n !== null) map.set(idx, n);
  }
  return map;
}

export type PollResult = { counters: IfaceCounters[]; bits: 32 | 64 };

/** Octet counters + oper status per interface. Throws on timeout/unreachable. */
export async function pollCounters(
  address: string,
  port: number,
  creds: SnmpCreds,
): Promise<PollResult> {
  const session = openSession(address, port, creds);
  try {
    // 64-bit HC preferred; an agent that serves nothing (empty, not error —
    // errors mean unreachable/auth failure and fail the poll) falls back to
    // 32-bit, whose wraps are handled at delta time.
    let bits: 32 | 64 = 64;
    let inMap = await counterColumn(session, POLL_COL.hcIn);
    let outMap = await counterColumn(session, POLL_COL.hcOut);
    if (inMap.size === 0 && outMap.size === 0) {
      bits = 32;
      inMap = await counterColumn(session, POLL_COL.in32);
      outMap = await counterColumn(session, POLL_COL.out32);
    }
    const statusMap = new Map<number, string>();
    for (const v of await subtree(session, POLL_COL.operStatus)) {
      const idx = Number(v.oid.slice(POLL_COL.operStatus.length + 1));
      if (Number.isInteger(idx)) statusMap.set(idx, OPER_STATUS[valueText(v)] ?? valueText(v));
    }
    const indexes = new Set([...inMap.keys(), ...outMap.keys(), ...statusMap.keys()]);
    const counters = [...indexes]
      .sort((a, b) => a - b)
      .map((ifIndex) => ({
        ifIndex,
        inOctets: inMap.get(ifIndex) ?? null,
        outOctets: outMap.get(ifIndex) ?? null,
        operStatus: statusMap.get(ifIndex) ?? "",
      }));
    return { counters, bits };
  } finally {
    session.close();
  }
}
