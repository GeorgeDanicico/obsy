"use client";

import { useEffect, useMemo, useState } from "react";

import { RangePicker, StatusDot, TimeSeriesChart, UptimeBadge, UptimeBars, rangeToWindow, type Range, type Series, type UptimeDay } from "../../components/charts";

function gen(from: number, to: number, points: number, base: number, amp: number, seed: number, gapAt?: number): Series["data"] {
  const step = (to - from) / points;
  return Array.from({ length: points + 1 }, (_, i) => {
    const ts = from + i * step;
    const v = base + Math.sin(i / 6 + seed) * amp + Math.sin(i * 1.7 + seed * 3) * amp * 0.25;
    const gap = gapAt != null && i > points * gapAt && i < points * (gapAt + 0.08);
    return { ts, value: gap ? null : Math.max(0, v), min: Math.max(0, v - amp * 0.4), max: v + amp * 0.5 };
  });
}

export default function ChartsDemo() {
  const [range, setRange] = useState<Range>("24h");
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => setNow(Date.now()), []);
  const win = useMemo(() => (now ? rangeToWindow(range, now) : null), [range, now]);
  const bars = useMemo<UptimeDay[]>(() => {
    if (!now) return [];
    const d0 = new Date(now); d0.setHours(0, 0, 0, 0);
    return Array.from({ length: 90 }, (_, i) => {
      const day = d0.getTime() - (89 - i) * 86_400_000;
      if (i < 6) return { day, total: 0, ok: 0, percent: null };
      const total = 1440;
      const ok = i === 40 ? 1300 : i === 60 ? 1425 : i === 75 ? 1100 : i % 17 === 0 ? 1438 : total;
      return { day, total, ok, percent: (ok / total) * 100 };
    });
  }, [now]);
  if (!win) return <div className="content-wrap">Loading…</div>;
  const { from, to, points } = win;
  const resp: Series[] = [{ key: "r", label: "Response time", data: gen(from, to, points, 220, 90, 1, 0.55) }];
  const cpu: Series[] = [{ key: "c", label: "CPU", data: gen(from, to, points, 40, 25, 2) }, { key: "m", label: "Memory", color: "var(--green)", data: gen(from, to, points, 60, 8, 4) }, { key: "d", label: "Disk", color: "var(--orange)", data: gen(from, to, points, 30, 2, 6) }];
  const panel = (title: string, children: React.ReactNode) => <section className="panel" style={{ padding: 18, marginBottom: 14 }}><h2 style={{ marginBottom: 14 }}>{title}</h2>{children}</section>;
  return <div className="content-wrap">
    <div style={{ alignItems: "center", display: "flex", justifyContent: "space-between", marginBottom: 20 }}><h1>Chart components</h1><RangePicker onChange={setRange} value={range} /></div>
    {panel("Response time (area, band, threshold, gap)", <TimeSeriesChart area from={from} showBand series={resp} threshold={{ value: 300, label: "alert 300 ms" }} to={to} yFormat={(v) => `${Math.round(v)} ms`} />)}
    {panel("Host usage (3 series, percent)", <TimeSeriesChart from={from} series={cpu} to={to} yFormat={(v) => `${Math.round(v)}%`} yMax={100} />)}
    {panel("Empty", <TimeSeriesChart from={from} series={[{ key: "x", label: "x", data: [] }]} to={to} />)}
    {panel("Uptime strip (90 days)", <><UptimeBars bars={bars} /><div style={{ alignItems: "center", display: "flex", flexWrap: "wrap", gap: 14, marginTop: 14 }}><StatusDot pulse status="up" /><StatusDot status="degraded" /><StatusDot status="down" /><StatusDot status="unknown" /><UptimeBadge percent={99.98} /><UptimeBadge percent={99.2} /><UptimeBadge percent={96} /><UptimeBadge percent={80.5} /><UptimeBadge percent={null} /></div></>)}
    <div style={{ maxWidth: 300 }}>{panel("Narrow container", <UptimeBars bars={bars} />)}</div>
  </div>;
}
