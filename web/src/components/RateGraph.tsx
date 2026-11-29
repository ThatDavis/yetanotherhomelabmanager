import { useEffect, useState } from "react";
import { api, type RatesResponse } from "../api";

// Throughput line graph (SVG, no chart lib) — IN and OUT rates over the
// selected range. Null points (counter reset) render as gaps, never spikes.

const RANGES = ["24h", "7d", "30d"] as const;

function humanBps(bps: number): string {
  if (bps >= 1e9) return `${(bps / 1e9).toFixed(1)}Gbps`;
  if (bps >= 1e6) return `${(bps / 1e6).toFixed(1)}Mbps`;
  if (bps >= 1e3) return `${(bps / 1e3).toFixed(1)}kbps`;
  return `${Math.round(bps)}bps`;
}

// Split a series into polyline segments at null points (counter resets).
function segments(
  points: { inBps: number | null; outBps: number | null }[],
  key: "inBps" | "outBps",
  width: number,
  height: number,
  max: number,
): string[] {
  const segs: string[] = [];
  let cur: string[] = [];
  points.forEach((p, i) => {
    const v = p[key];
    if (v === null) {
      if (cur.length > 1) segs.push(cur.join(" "));
      cur = [];
      return;
    }
    const x = Math.round((points.length > 1 ? (i / (points.length - 1)) * width : 0) * 10) / 10;
    const y = Math.round((height - (v / max) * (height - 4) - 2) * 10) / 10;
    cur.push(`${x},${y}`);
  });
  if (cur.length > 1) segs.push(cur.join(" "));
  return segs;
}

export function RateGraph({
  deviceId,
  interfaceId,
  width = 680,
  height = 72,
}: {
  deviceId: string;
  interfaceId: string;
  width?: number;
  height?: number;
}) {
  const [range, setRange] = useState<(typeof RANGES)[number]>("24h");
  const [data, setData] = useState<RatesResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setData(null);
    setError(null);
    api<RatesResponse>(`/devices/${deviceId}/interfaces/${interfaceId}/rates?range=${range}`)
      .then(setData)
      .catch((err) => setError((err as Error).message));
  }, [deviceId, interfaceId, range]);

  const points = data?.points ?? [];
  const max = Math.max(1, ...points.flatMap((p) => [p.inBps ?? 0, p.outBps ?? 0]));
  const inSegs = segments(points, "inBps", width, height, max);
  const outSegs = segments(points, "outBps", width, height, max);

  return (
    <div className="mt-1">
      <div className="mb-1 flex items-center gap-2">
        <span className="micro-label">
          ▚ THROUGHPUT ({data?.granularity ?? "…"} avg, max {humanBps(max)})
        </span>
        <span className="micro-label text-sapphire">IN</span>
        <span className="micro-label text-mauve">OUT</span>
        {RANGES.map((r) => (
          <button
            key={r}
            type="button"
            onClick={() => setRange(r)}
            className={`micro-label ${range === r ? "text-text" : "text-subtext0 hover:text-text"}`}
          >
            {r.toUpperCase()}
          </button>
        ))}
      </div>
      {error && <div className="font-mono text-xs text-status-error">{error}</div>}
      {!error && data && points.length === 0 && (
        <div className="font-mono text-xs text-subtext0">
          no samples yet — polls land every 60s once polling is enabled
        </div>
      )}
      {!error && data && points.length > 0 && (
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="w-full border border-surface0 bg-crust"
          role="img"
          aria-label="throughput graph"
        >
          <line
            x1="0"
            y1={height - 1}
            x2={width}
            y2={height - 1}
            stroke="var(--color-surface0)"
            strokeWidth="1"
          />
          {inSegs.map((s) => (
            <polyline
              key={`in${s.slice(0, 12)}`}
              points={s}
              fill="none"
              stroke="var(--color-sapphire)"
              strokeWidth="1.5"
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          ))}
          {outSegs.map((s) => (
            <polyline
              key={`out${s.slice(0, 12)}`}
              points={s}
              fill="none"
              stroke="var(--color-mauve)"
              strokeWidth="1.5"
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          ))}
        </svg>
      )}
    </div>
  );
}
