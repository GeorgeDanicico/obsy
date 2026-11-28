"use client";

import { useState, type KeyboardEvent } from "react";

import { formatUptime, uptimeTone } from "./helpers";
import { useElementWidth } from "./use-element-width";

/** `day` is the start of a UTC day (ms); `total`/`ok` count checks (0 when the percent has another source). */
export type UptimeDay = { day: number; total: number; ok: number; percent: number | null };
export type UptimeBarsProps = {
  bars: UptimeDay[];
  /** Max bars shown on wide containers (default 90). */
  count?: number;
  /** Below this container width only the last `compactCount` bars are shown. */
  compactBelow?: number;
  compactCount?: number;
  height?: number;
};

// Bars are UTC days: format them in UTC, or east of UTC+12 / west of UTC-12 the label shows the wrong date.
const fmtDate = (ts: number) => new Date(ts).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

export function UptimeBars({ bars, count = 90, compactBelow = 420, compactCount = 30, height = 28 }: UptimeBarsProps) {
  const [ref, width] = useElementWidth<HTMLDivElement>();
  const [active, setActive] = useState<number | null>(null);
  const limit = width != null && width < compactBelow ? compactCount : count;
  const shown = bars.slice(-limit);
  const cur = active != null && active < shown.length ? shown[active] : null;
  const failed = cur ? Math.max(0, cur.total - cur.ok) : 0;
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const last = shown.length - 1;
    const c = active ?? (e.key === "ArrowLeft" ? last + 1 : -1);
    let n: number;
    if (e.key === "ArrowRight") n = Math.min(last, c + 1);
    else if (e.key === "ArrowLeft") n = Math.max(0, c - 1);
    else if (e.key === "Home") n = 0;
    else if (e.key === "End") n = last;
    else if (e.key === "Escape") { setActive(null); return; }
    else return;
    e.preventDefault();
    setActive(n);
  };
  const pos = active != null && shown.length ? (active + 0.5) / shown.length : 0;
  const days = shown.length;
  return <div className="ch-uptime">
    <div aria-label={`Uptime for the last ${days} days. Use arrow keys to inspect each day.`} className="ch-bars" onBlur={() => setActive(null)} onKeyDown={onKey} onPointerLeave={(e) => { if (e.pointerType !== "touch") setActive(null); }} ref={ref} role="group" style={{ height }} tabIndex={shown.length ? 0 : -1}>
      {shown.map((b, i) => <span aria-hidden="true" className={`ch-bar ch-tone-${uptimeTone(b.percent)}${active === i ? " is-active" : ""}`} key={b.day} onPointerDown={() => setActive(i)} onPointerEnter={() => setActive(i)} />)}
      {cur ? <div className="ch-tooltip ch-bar-tip" role="status" style={{ left: `${Math.min(86, Math.max(14, pos * 100))}%` }}>
        <strong>{fmtDate(cur.day)}</strong>
        <span><i className={`ch-tone-${uptimeTone(cur.percent)}`} /><b>{cur.percent == null ? "No data" : formatUptime(cur.percent)}</b></span>
        {cur.percent != null && cur.total > 0 ? <small>{failed === 0 ? "No failed checks" : `${failed} of ${cur.total} checks failed`}</small> : null}
      </div> : null}
    </div>
    <div className="ch-bars-axis"><span>{days > 1 ? `${days - 1} days ago` : "Today"}</span><span>Today</span></div>
  </div>;
}
