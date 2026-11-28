"use client";

import { useMemo } from "react";
import { ChartPanel } from "@/app/components/chart-panel";
import { Icon } from "@/app/components/icons";
import { Loading } from "@/app/components/loading";
import { RangePicker, TimeSeriesChart } from "@/app/components/charts";
import { formatBytes, formatRate, timeAgo } from "@/app/components/format";
import { field, historyUrl, ratio, type HistoryBody, type HistoryPoint } from "@/app/components/history";
import { usePolling } from "@/app/components/use-polling";
import { useRange } from "@/app/components/use-range";
import type { DashboardMetrics } from "@/lib/collector/snapshot";
import { Processes } from "./processes";

const pct = (v: number) => `${Math.round(v)}%`;


export function HostView() {
  const [range, setRange] = useRange("24h");
  const history = usePolling<HistoryBody>(historyUrl("host", null, range), 60_000);
  const live = usePolling<DashboardMetrics>("/api/metrics", 5_000);
  const points = useMemo(() => (history.data?.series.host ?? []) as HistoryPoint[], [history.data]);
  const from = history.data?.from ?? Date.now() - 86_400_000;
  const to = history.data?.to ?? Date.now();
  const s = useMemo(() => ({
    cpu: field(points, "cpu"),
    mem: ratio(points, "memUsed", "memTotal"),
    disk: ratio(points, "diskUsed", "diskTotal"),
    rx: field(points, "netRx"),
    tx: field(points, "netTx"),
    load: field(points, "load1"),
  }), [points]);
  const sys = live.data?.system;
  return <>
    <div className="page-heading"><div><p className="eyebrow">Host</p><h1>{live.data?.hostname ?? "Host"}</h1><p className="subheading">{sys ? `${sys.cpuCores} vCPU · ${formatBytes(sys.memoryTotalBytes)} RAM · ${formatBytes(sys.diskTotalBytes)} disk` : "CPU, memory, disk, network and the busiest processes."}</p></div><div className="heading-actions">{live.data ? <div className="last-updated"><span className="pulse-dot" />Updated {timeAgo(live.data.generatedAt)}</div> : null}<RangePicker onChange={setRange} value={range} /></div></div>
    {history.error ? <div className="error-banner"><Icon name="alert" size={16} />{history.error}</div> : null}
    {!history.data && !history.error ? <Loading text="Loading history…" /> : <div className="chart-grid">
      <ChartPanel title="CPU" sub={sys ? `Now ${pct(sys.cpuPercent)}` : undefined}><TimeSeriesChart area from={from} series={[{ key: "cpu", label: "CPU", data: s.cpu }]} showBand to={to} yFormat={pct} yMax={100} /></ChartPanel>
      <ChartPanel title="Memory" sub={sys ? `Now ${pct(sys.memoryPercent)} · ${formatBytes(sys.memoryUsedBytes)} used` : undefined}><TimeSeriesChart area from={from} series={[{ key: "mem", label: "Memory", color: "var(--green)", data: s.mem }]} to={to} yFormat={pct} yMax={100} /></ChartPanel>
      <ChartPanel title="Disk" sub={sys ? `Now ${pct(sys.diskPercent)} · ${formatBytes(sys.diskUsedBytes)} used` : undefined}><TimeSeriesChart area from={from} series={[{ key: "disk", label: "Disk", color: "var(--orange)", data: s.disk }]} to={to} yFormat={pct} yMax={100} /></ChartPanel>
      <ChartPanel title="Network" sub="Received and sent per second"><TimeSeriesChart from={from} series={[{ key: "rx", label: "Received", data: s.rx }, { key: "tx", label: "Sent", color: "var(--orange)", data: s.tx }]} to={to} yFormat={formatRate} /></ChartPanel>
      <ChartPanel title="Load average" sub="1 minute"><TimeSeriesChart area from={from} series={[{ key: "load", label: "Load (1 min)", color: "var(--slate)", data: s.load }]} showBand to={to} yFormat={(v) => v.toFixed(2)} /></ChartPanel>
    </div>}
    {live.data ? <Processes processes={live.data.processes} /> : live.error ? <div className="error-banner"><Icon name="alert" size={16} />{live.error}</div> : null}
  </>;
}
