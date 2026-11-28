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
