/** Pure helpers shared by the chart components (no DOM, no React). */

export type Range = "1h" | "24h" | "7d" | "30d";
export const RANGES: Range[] = ["1h", "24h", "7d", "30d"];

const RANGE_MS: Record<Range, number> = { "1h": 3_600_000, "24h": 86_400_000, "7d": 7 * 86_400_000, "30d": 30 * 86_400_000 };
const RANGE_POINTS: Record<Range, number> = { "1h": 60, "24h": 96, "7d": 168, "30d": 120 };

/** Time window and suggested number of data points (buckets) for a range. */
export function rangeToWindow(range: Range, now: number): { from: number; to: number; points: number } {
  return { from: now - RANGE_MS[range], to: now, points: RANGE_POINTS[range] };
}

const clean = (n: number) => Number(n.toPrecision(12));

/** Round tick values covering [min, max], about `count` of them (never many more). */
export function niceTicks(min: number, max: number, count = 4): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0, 1];
  if (min > max) [min, max] = [max, min];
  if (min === max) {
    if (min === 0) return [0, 1];
    const pad = Math.abs(min) * 0.1;
    min -= pad;
    max += pad;
  }
  const raw = (max - min) / Math.max(1, count - 1);
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = clean([1, 2, 2.5, 5, 10].map((m) => m * pow).find((s) => s >= raw * 0.999999) ?? 10 * pow);
  const first = clean(Math.floor(min / step + 1e-9) * step);
  const ticks: number[] = [];
  for (let i = 0; ticks.length < 50; i++) {
    const v = clean(first + i * step);
    ticks.push(v);
    if (v >= max - step * 1e-9) break;
  }
  return ticks;
}

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const STEPS = [MIN, 5 * MIN, 10 * MIN, 15 * MIN, 30 * MIN, HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, DAY, 2 * DAY, 7 * DAY, 14 * DAY];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const p2 = (n: number) => String(n).padStart(2, "0");

export const fmtClock = (ts: number) => { const d = new Date(ts); return `${p2(d.getHours())}:${p2(d.getMinutes())}`; };
export const fmtDay = (ts: number) => { const d = new Date(ts); return `${d.getDate()} ${MONTHS[d.getMonth()]}`; };
export const fmtDateTime = (ts: number) => `${fmtDay(ts)} ${fmtClock(ts)}`;

/** Time axis ticks in local time: HH:mm for ranges up to 24 h, otherwise day/month. */
export function timeTicks(from: number, to: number, maxTicks = 6): { ts: number; label: string }[] {
  if (!(to > from)) return [];
  const span = to - from;
  const step = STEPS.find((s) => span / s <= maxTicks) ?? STEPS[STEPS.length - 1];
  const ticks: { ts: number; label: string }[] = [];
  if (step >= DAY) {
    const days = Math.round(step / DAY);
    const start = new Date(from);
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate());
    if (d.getTime() < from) d.setDate(d.getDate() + 1);
    for (; d.getTime() <= to; d.setDate(d.getDate() + days)) ticks.push({ ts: d.getTime(), label: fmtDay(d.getTime()) });
    return ticks;
  }
  const off = new Date(from).getTimezoneOffset() * MIN;
  for (let t = Math.ceil((from - off) / step) * step + off; t <= to; t += step) {
    const d = new Date(t);
    const midnight = d.getHours() === 0 && d.getMinutes() === 0;
    ticks.push({ ts: t, label: span > DAY && midnight ? fmtDay(t) : fmtClock(t) });
  }
  return ticks;
}

export type Pt = { x: number; y: number } | null;

const f = (n: number) => String(Math.round(n * 100) / 100);

/** Split points into runs of consecutive non-null points. */
export function segments(points: Pt[]): { x: number; y: number }[][] {
  const out: { x: number; y: number }[][] = [];
  let cur: { x: number; y: number }[] = [];
  for (const p of points) {
    if (p) cur.push(p);
    else if (cur.length) { out.push(cur); cur = []; }
  }
  if (cur.length) out.push(cur);
  return out;
}

/** SVG path for a line; a null point starts a new sub-path (a gap). A lone point becomes a dot (zero-length segment). */
export function buildPath(points: Pt[]): string {
  return segments(points).map((s) => (s.length === 1 ? `M${f(s[0].x)} ${f(s[0].y)}h0` : `M${s.map((p) => `${f(p.x)} ${f(p.y)}`).join("L")}`)).join("");
}

/** Closed area paths (down to baseY) per gap-separated segment. */
export function buildAreaPath(points: Pt[], baseY: number): string {
  return segments(points).filter((s) => s.length > 1).map((s) => `M${f(s[0].x)} ${f(baseY)}L${s.map((p) => `${f(p.x)} ${f(p.y)}`).join("L")}L${f(s[s.length - 1].x)} ${f(baseY)}Z`).join("");
}

/** Closed band between an upper and lower line, per segment where both exist. */
export function buildBandPath(upper: Pt[], lower: Pt[]): string {
  const out: string[] = [];
  let run: { u: { x: number; y: number }; l: { x: number; y: number } }[] = [];
  const flush = () => {
    if (run.length > 1) out.push(`M${run.map((r) => `${f(r.u.x)} ${f(r.u.y)}`).join("L")}L${[...run].reverse().map((r) => `${f(r.l.x)} ${f(r.l.y)}`).join("L")}Z`);
    run = [];
  };
  upper.forEach((u, i) => { const l = lower[i]; if (u && l) run.push({ u, l }); else flush(); });
  flush();
  return out.join("");
}

export type UptimeTone = "ok" | "good" | "warn" | "bad" | "none";

export function uptimeTone(percent: number | null | undefined): UptimeTone {
  if (percent == null || Number.isNaN(percent)) return "none";
  if (percent >= 99.9) return "ok";
  if (percent >= 99) return "good";
  if (percent >= 95) return "warn";
  return "bad";
}

export function formatUptime(percent: number | null | undefined): string {
  if (percent == null || Number.isNaN(percent)) return "—";
  // Never round a non-perfect value up to "100.00".
  const v = percent < 100 && percent > 99.995 ? 99.99 : percent;
  return `${v.toFixed(2)} %`;
}

/** Index of the value in a sorted array closest to `target`. */
export function nearestIndex(sorted: number[], target: number): number {
  if (!sorted.length) return -1;
  let lo = 0, hi = sorted.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < target) lo = mid + 1; else hi = mid;
  }
  return lo > 0 && target - sorted[lo - 1] <= sorted[lo] - target ? lo - 1 : lo;
}
