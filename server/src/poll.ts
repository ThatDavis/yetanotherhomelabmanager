import { prisma } from "./db.js";
import { loadSecret } from "./secrets.js";
import type { SnmpCreds } from "./snmp.js";

// NOC.2 polling support: shared device-credentials loader (routes + poll
// step), wrap-aware counter delta math, rollup (scheduler-called).

/** Decrypted SNMP creds for a device; null when device/secret unparseable. */
export async function credsForDevice(
  deviceId: string,
): Promise<{ creds: SnmpCreds; port: number; address: string } | null> {
  const device = await prisma.device.findUnique({
    where: { id: deviceId },
    include: { profile: true },
  });
  if (!device) return null;
  const raw = await loadSecret(device.profile.secretRef);
  if (!raw) return null;
  try {
    return {
      creds: JSON.parse(raw) as SnmpCreds,
      port: device.profile.port,
      address: device.address,
    };
  } catch {
    return null;
  }
}

/**
 * Delta between two counter readings in octets, or null when the counter
 * reset (negative delta — device reboot / agent restart; the interval's rate
 * is unknown, graphed as a gap). `bits` wraps the modulus: 64-bit counters
 * effectively never wrap, 32-bit counters wrap in 34s at 100 Mbps, so a
 * small negative delta on 32-bit is a wrap, not a reset — add 2^32 once.
 * A 32-bit counter can't reset AND wrap in one interval, so this is safe.
 */
export function counterDelta(prev: bigint, next: bigint, bits: 32 | 64): bigint | null {
  if (next >= prev) return next - prev;
  if (bits === 32) {
    const wrapped = next + (1n << 32n) - prev;
    // Wrap only plausible when the counter was near the top; otherwise reset.
    if (wrapped >= 0n && prev > (1n << 31n)) return wrapped;
  }
  return null;
}

// ---- rollup (scheduler-called) + rate read-path helpers ----

export const RAW_RETENTION_MS = 48 * 60 * 60 * 1000; // raw samples: 48h
const TIERS = [
  { tierMin: 5, retentionMs: 30 * 24 * 60 * 60 * 1000 }, // 5m buckets: 30d
  { tierMin: 60, retentionMs: 365 * 24 * 60 * 60 * 1000 }, // 1h buckets: 1y
] as const;

/** UTC floor of the tierMin-sized bucket containing d. */
export function bucketFloor(d: Date, tierMin: number): Date {
  const ms = tierMin * 60_000;
  return new Date(Math.floor(d.getTime() / ms) * ms);
}

export type SampleRow = { at: Date; inOctets: bigint; outOctets: bigint; bits: number };
export type RatePoint = { at: Date; inBps: number | null; outBps: number | null };

/**
 * Per-interval rates (bytes→bits/sec) between consecutive samples. A reset
 * interval (counterDelta null) yields null — graphs show a gap, never a
 * negative or a wrap spike. The interval's point is stamped at its END.
 */
export function ratesFromSamples(samples: SampleRow[]): RatePoint[] {
  const points: RatePoint[] = [];
  for (let i = 1; i < samples.length; i++) {
    const prev = samples[i - 1] as SampleRow;
    const next = samples[i] as SampleRow;
    const secs = (next.at.getTime() - prev.at.getTime()) / 1000;
    const bits = next.bits === 32 ? (32 as const) : (64 as const);
    const inD = counterDelta(prev.inOctets, next.inOctets, bits);
    const outD = counterDelta(prev.outOctets, next.outOctets, bits);
    points.push({
      at: next.at,
      inBps: inD === null || secs <= 0 ? null : (Number(inD) * 8) / secs,
      outBps: outD === null || secs <= 0 ? null : (Number(outD) * 8) / secs,
    });
  }
  return points;
}

const mean = (vals: number[]): number => vals.reduce((a, b) => a + b, 0) / vals.length;
const nonNull = (vals: (number | null)[]): number[] => vals.filter((v): v is number => v !== null);

type BucketRow = {
  interfaceId: string;
  tierMin: number;
  bucketAt: Date;
  avgInBps: number;
  avgOutBps: number;
};

/**
 * Roll up raw samples → 5m buckets and 5m → 1h, then prune per retention
 * tiers. Rollup always runs BEFORE prune; unique (interfaceId, tierMin,
 * bucketAt) + skip-existing makes re-runs idempotent.
 */
export async function rollupAndPrune(now = new Date()): Promise<void> {
  await rollupRaw(now);
  await rollupTier5to60(now);
  await prisma.interfaceSample.deleteMany({
    where: { at: { lt: new Date(now.getTime() - RAW_RETENTION_MS) } },
  });
  for (const t of TIERS)
    await prisma.interfaceRateBucket.deleteMany({
      where: { tierMin: t.tierMin, bucketAt: { lt: new Date(now.getTime() - t.retentionMs) } },
    });
}

// Raw samples → 5m buckets of mean per-interval rates. Only completed
// buckets; intervals straddling a bucket boundary are dropped (the next
// bucket's first pair starts fresh) — acceptable and standard.
async function rollupRaw(now: Date): Promise<void> {
  const refs = await prisma.interfaceSample.findMany({
    select: { interfaceId: true },
    distinct: ["interfaceId"],
  });
  for (const { interfaceId } of refs) {
    const samples = await prisma.interfaceSample.findMany({
      where: { interfaceId },
      orderBy: { at: "asc" },
    });
    if (samples.length < 2) continue;
    const existing = new Set(
      (
        await prisma.interfaceRateBucket.findMany({
          where: { interfaceId, tierMin: 5 },
          select: { bucketAt: true },
        })
      ).map((b) => b.bucketAt.getTime()),
    );
    const rows: BucketRow[] = [];
    const byBucket = new Map<number, SampleRow[]>();
    for (const s of samples) {
      const b = bucketFloor(s.at, 5).getTime();
      const list = byBucket.get(b) ?? [];
      list.push(s);
      byBucket.set(b, list);
    }
    for (const [b, bucketSamples] of byBucket) {
      if (b + 5 * 60_000 > now.getTime() || existing.has(b)) continue;
      const rates = ratesFromSamples(bucketSamples);
      const inRates = nonNull(rates.map((r) => r.inBps));
      const outRates = nonNull(rates.map((r) => r.outBps));
      if (inRates.length === 0 && outRates.length === 0) continue;
      rows.push({
        interfaceId,
        tierMin: 5,
        bucketAt: new Date(b),
        avgInBps: inRates.length ? mean(inRates) : 0,
        avgOutBps: outRates.length ? mean(outRates) : 0,
      });
    }
    await prisma.interfaceRateBucket.createMany({ data: rows, skipDuplicates: true });
  }
}

// 5m buckets → 1h buckets (mean of present 5m averages per UTC hour).
async function rollupTier5to60(now: Date): Promise<void> {
  const refs = await prisma.interfaceRateBucket.findMany({
    where: { tierMin: 5 },
    select: { interfaceId: true },
    distinct: ["interfaceId"],
  });
  for (const { interfaceId } of refs) {
    const buckets = await prisma.interfaceRateBucket.findMany({
      where: { interfaceId, tierMin: 5 },
      orderBy: { bucketAt: "asc" },
    });
    const existing = new Set(
      (
        await prisma.interfaceRateBucket.findMany({
          where: { interfaceId, tierMin: 60 },
          select: { bucketAt: true },
        })
      ).map((b) => b.bucketAt.getTime()),
    );
    const byHour = new Map<number, { inB: number[]; outB: number[] }>();
    for (const bkt of buckets) {
      const h = bucketFloor(bkt.bucketAt, 60).getTime();
      const agg = byHour.get(h) ?? { inB: [], outB: [] };
      agg.inB.push(bkt.avgInBps);
      agg.outB.push(bkt.avgOutBps);
      byHour.set(h, agg);
    }
    const rows: BucketRow[] = [];
    for (const [h, agg] of byHour) {
      if (h + 60 * 60_000 > now.getTime() || existing.has(h)) continue;
      rows.push({
        interfaceId,
        tierMin: 60,
        bucketAt: new Date(h),
        avgInBps: mean(agg.inB),
        avgOutBps: mean(agg.outB),
      });
    }
    await prisma.interfaceRateBucket.createMany({ data: rows, skipDuplicates: true });
  }
}
