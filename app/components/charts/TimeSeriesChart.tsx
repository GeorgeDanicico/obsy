"use client";

import { memo, useMemo, useState, type KeyboardEvent, type PointerEvent } from "react";

import { buildAreaPath, buildBandPath, buildPath, fmtDateTime, nearestIndex, niceTicks, timeTicks, type Pt } from "./helpers";
import { useElementWidth } from "./use-element-width";

export type SeriesPoint = { ts: number; value: number | null; min?: number; max?: number };
export type Series = { key: string; label: string; color?: string; data: SeriesPoint[] };
export type TimeSeriesChartProps = {
  series: Series[];
  from: number;
  to: number;
  height?: number;
  yFormat?: (v: number) => string;
  yMax?: number;
  threshold?: { value: number; label?: string };
  showBand?: boolean;
  /** Fill under the lines. */
  area?: boolean;
  emptyLabel?: string;
  ariaLabel?: string;
};

export const SERIES_COLORS = ["var(--purple)", "var(--green)", "var(--orange)", "var(--slate)", "#d9534f"];
const M = { top: 8, bottom: 22, right: 12 };
const defaultFormat = (v: number) => String(Math.round(v * 100) / 100);

type Layout = { width: number; height: number; left: number; plotW: number; plotH: number; x: (ts: number) => number; y: (v: number) => number; yTicks: number[]; yLabels: string[] };
type Lines = { key: string; color: string; line: string; area: string; band: string; dots: Pt[] }[];

/** Static layer: only re-renders when data/size change, never on hover. */
const StaticLayer = memo(function StaticLayer({ layout, lines, xTicks, threshold, yFormat, area }: { layout: Layout; lines: Lines; xTicks: { ts: number; label: string }[]; threshold?: TimeSeriesChartProps["threshold"]; yFormat: (v: number) => string; area: boolean }) {
  const { width, height, left, plotW, plotH, x, y, yTicks, yLabels } = layout;
  return <svg aria-hidden="true" className="ch-svg" height={height} viewBox={`0 0 ${width} ${height}`} width={width}>
    {yTicks.map((t, i) => <g key={t}><line className="ch-grid" x1={left} x2={left + plotW} y1={y(t)} y2={y(t)} /><text className="ch-axis-label" dominantBaseline="middle" textAnchor="end" x={left - 7} y={y(t)}>{yLabels[i]}</text></g>)}
    {xTicks.map((t) => { const tx = x(t.ts); return <text className="ch-axis-label" key={t.ts} textAnchor={tx < left + 14 ? "start" : tx > left + plotW - 14 ? "end" : "middle"} x={tx} y={M.top + plotH + 15}>{t.label}</text>; })}
    {lines.map((l) => <g key={l.key} style={{ color: l.color }}>
      {l.band ? <path className="ch-band" d={l.band} /> : null}
      {area && l.area ? <path className="ch-area" d={l.area} /> : null}
      <path className="ch-line" d={l.line} />
    </g>)}
    {threshold ? <g><line className="ch-threshold" x1={left} x2={left + plotW} y1={y(threshold.value)} y2={y(threshold.value)} /><text className="ch-threshold-label" textAnchor="end" x={left + plotW - 3} y={y(threshold.value) - 4}>{threshold.label ?? yFormat(threshold.value)}</text></g> : null}
  </svg>;
});

export function TimeSeriesChart({ series, from, to, height = 200, yFormat = defaultFormat, yMax, threshold, showBand = false, area = false, emptyLabel = "No data for this period", ariaLabel }: TimeSeriesChartProps) {
  const [ref, width] = useElementWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const colors = useMemo(() => series.map((s, i) => s.color ?? SERIES_COLORS[i % SERIES_COLORS.length]), [series]);
  const hasData = series.some((s) => s.data.some((p) => p.value != null));

  const model = useMemo(() => {
    if (!width || !hasData) return null;
    let lo = Infinity, hi = -Infinity;
    for (const s of series) for (const p of s.data) {
      if (p.value == null || p.ts < from || p.ts > to) continue;
      lo = Math.min(lo, showBand && p.min != null ? Math.min(p.min, p.value) : p.value);
      hi = Math.max(hi, showBand && p.max != null ? Math.max(p.max, p.value) : p.value);
    }
    if (!Number.isFinite(lo)) { lo = 0; hi = 1; }
    if (threshold) { lo = Math.min(lo, threshold.value); hi = Math.max(hi, threshold.value); }
    if (yMax != null) hi = Math.max(yMax, yMax);
    const base = lo >= 0 ? 0 : lo;
    const yTicks = niceTicks(base, yMax != null ? yMax : hi, 4);
    const yLo = yTicks[0], yHi = yTicks[yTicks.length - 1];
    const yLabels = yTicks.map(yFormat);
    const left = Math.max(...yLabels.map((l) => l.length)) * 6.2 + 14;
    const plotW = Math.max(40, width - left - M.right);
    const plotH = height - M.top - M.bottom;
    const x = (ts: number) => left + ((ts - from) / (to - from)) * plotW;
    const y = (v: number) => M.top + plotH - ((v - yLo) / (yHi - yLo || 1)) * plotH;
    const layout: Layout = { width, height, left, plotW, plotH, x, y, yTicks, yLabels };

    // Break lines where a time gap is much larger than the typical step (missing buckets).
    const lines: Lines = series.map((s, i) => {
      const data = s.data.filter((p) => p.ts >= from && p.ts <= to).sort((a, b) => a.ts - b.ts);
      const deltas = data.slice(1).map((p, k) => p.ts - data[k].ts).sort((a, b) => a - b);
      const step = deltas.length ? deltas[Math.floor(deltas.length / 2)] : 0;
      const pt = (ts: number, v: number | null): Pt => (v == null || Number.isNaN(v) ? null : { x: x(ts), y: y(Math.min(Math.max(v, yLo), yHi)) });
      const dots: Pt[] = [], upper: Pt[] = [], lower: Pt[] = [];
      data.forEach((p, k) => {
        if (k > 0 && step > 0 && p.ts - data[k - 1].ts > step * 2.5) { dots.push(null); upper.push(null); lower.push(null); }
        dots.push(pt(p.ts, p.value));
        const withBand = p.value != null && p.min != null && p.max != null;
        upper.push(withBand ? pt(p.ts, p.max!) : null);
        lower.push(withBand ? pt(p.ts, p.min!) : null);
      });
      return { key: s.key, color: colors[i], line: buildPath(dots), area: buildAreaPath(dots, y(yLo)), band: showBand ? buildBandPath(upper, lower) : "", dots };
    });
    const allTs = [...new Set(series.flatMap((s) => s.data.filter((p) => p.value != null && p.ts >= from && p.ts <= to).map((p) => p.ts)))].sort((a, b) => a - b);
    const xTicks = timeTicks(from, to, Math.max(2, Math.floor(plotW / 78)));
    const lookups = series.map((s) => new Map(s.data.map((p) => [p.ts, p])));
    return { layout, lines, allTs, xTicks, lookups };
  }, [width, hasData, series, from, to, height, yFormat, yMax, threshold, showBand, colors]);

  const moveTo = (clientX: number, el: HTMLElement) => {
    if (!model) return;
    const rect = el.getBoundingClientRect();
    const ts = from + ((clientX - rect.left - model.layout.left) / model.layout.plotW) * (to - from);
    const idx = nearestIndex(model.allTs, ts);
    setHover(idx < 0 ? null : idx);
  };
  const onPointer = (e: PointerEvent<HTMLDivElement>) => moveTo(e.clientX, e.currentTarget);
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!model || !model.allTs.length) return;
    const last = model.allTs.length - 1;
    const cur = hover ?? (e.key === "ArrowLeft" ? last + 1 : -1);
    let next: number | null = null;
    if (e.key === "ArrowRight") next = Math.min(last, cur + 1);
    else if (e.key === "ArrowLeft") next = Math.max(0, cur - 1);
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = last;
    else if (e.key === "Escape") { setHover(null); return; }
    else return;
    e.preventDefault();
    setHover(next);
  };

  const hoverTs = model && hover != null ? model.allTs[hover] : null;
  const hx = model && hoverTs != null ? model.layout.x(hoverTs) : 0;
  const flip = model ? hx > model.layout.width * 0.55 : false;

  return <div className="ch-chart">
    {series.length > 1 ? <div className="ch-legend">{series.map((s, i) => <span key={s.key}><i style={{ background: colors[i] }} />{s.label}</span>)}</div> : null}
    <div aria-label={ariaLabel ?? `Time series chart: ${series.map((s) => s.label).join(", ")}. Use arrow keys to inspect values.`} className="ch-plot" onBlur={() => setHover(null)} onKeyDown={onKey} onPointerLeave={(e) => { if (e.pointerType !== "touch") setHover(null); }} onPointerDown={onPointer} onPointerMove={onPointer} ref={ref} role="group" style={{ height }} tabIndex={hasData ? 0 : -1}>
      {!width ? null : !model ? <div className="ch-empty" style={{ height }}>{emptyLabel}</div> : <>
        <StaticLayer area={area} layout={model.layout} lines={model.lines} threshold={threshold} xTicks={model.xTicks} yFormat={yFormat} />
        {hoverTs != null ? <>
          <svg aria-hidden="true" className="ch-svg ch-hover" height={height} viewBox={`0 0 ${model.layout.width} ${height}`} width={model.layout.width}>
            <line className="ch-cross" x1={hx} x2={hx} y1={M.top} y2={M.top + model.layout.plotH} />
            {model.lookups.map((m, i) => { const p = m.get(hoverTs); return p && p.value != null ? <circle className="ch-dot" cx={hx} cy={model.layout.y(Math.min(Math.max(p.value, model.layout.yTicks[0]), model.layout.yTicks[model.layout.yTicks.length - 1]))} key={series[i].key} r={4} style={{ stroke: colors[i] }} /> : null; })}
          </svg>
          <div className="ch-tooltip" role="status" style={{ left: flip ? undefined : hx + 12, right: flip ? model.layout.width - hx + 12 : undefined }}>
            <strong>{fmtDateTime(hoverTs)}</strong>
            {series.map((s, i) => { const p = model.lookups[i].get(hoverTs); return <span key={s.key}><i style={{ background: colors[i] }} />{series.length > 1 ? <em>{s.label}</em> : null}<b>{p && p.value != null ? yFormat(p.value) : "—"}</b>{showBand && p && p.min != null && p.max != null ? <small>{yFormat(p.min)} – {yFormat(p.max)}</small> : null}</span>; })}
          </div>
        </> : null}
      </>}
    </div>
  </div>;
}
