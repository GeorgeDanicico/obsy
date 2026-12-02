import type { SeriesPoint } from "./charts";

export type HistoryPoint = { ts: number } & Record<string, number | null>;
export type CheckPoint = { ts: number; count: number; okCount: number; avgLatencyMs: number | null; maxLatencyMs: number | null };
export type HistoryBody = { scope: string; id: string | null; from: number; to: number; series: Record<string, unknown> };

export const historyUrl = (scope: string, id: string | null, range: string) =>
  `/api/history?scope=${scope}${id ? `&id=${encodeURIComponent(id)}` : ""}&range=${range}`;

const n = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** One field of the history points as chart points (with min/max band when the store has them). */
export function field(points: HistoryPoint[] | undefined, key: string, scale = 1): SeriesPoint[] {
  return (points ?? []).map((p) => {
    const v = n(p[key]);
    const lo = n(p[`${key}Min`]);
    const hi = n(p[`${key}Max`]);
    return { ts: p.ts, value: v === null ? null : v * scale, ...(lo !== null && hi !== null ? { min: lo * scale, max: hi * scale } : {}) };
  });
}

/** used / total as a percentage per point. */
export function ratio(points: HistoryPoint[] | undefined, used: string, total: string): SeriesPoint[] {
  return (points ?? []).map((p) => {
    const u = n(p[used]);
    const t = n(p[total]);
    return { ts: p.ts, value: u !== null && t ? (u / t) * 100 : null };
  });
}

export const hasData = (data: SeriesPoint[]) => data.some((p) => p.value !== null);
export const lastValue = (points: HistoryPoint[] | undefined, key: string): number | null => {
  for (let i = (points?.length ?? 0) - 1; i >= 0; i--) { const v = n(points![i][key]); if (v) return v; }
  return null;
};
