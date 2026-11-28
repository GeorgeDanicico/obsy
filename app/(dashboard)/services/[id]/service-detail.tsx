"use client";

import Link from "next/link";
import { useMemo } from "react";
import { ChartPanel } from "@/app/components/chart-panel";
import { Icon } from "@/app/components/icons";
import { Loading } from "@/app/components/loading";
import { RangePicker, StatusDot, TimeSeriesChart, UptimeBadge, UptimeBars, type Series } from "@/app/components/charts";
import { formatBytes, formatDuration, formatMs, timeAgo } from "@/app/components/format";
import { field, hasData, historyUrl, lastValue, type CheckPoint, type HistoryBody, type HistoryPoint } from "@/app/components/history";
import { CardLogMetrics, useLogMetrics } from "@/app/components/log-metrics";
import { RestartControl } from "@/app/components/restart-control";
import { toUptimeDays } from "@/app/components/status/service-row";
import { usePolling } from "@/app/components/use-polling";
import { useRange } from "@/app/components/use-range";
import type { AppMetrics, DashboardMetrics } from "@/lib/collector/snapshot";
import { containerLogsHref } from "@/lib/logs/view/filters";
import type { ServiceReport, StatusResponse } from "@/lib/status/types";

const pct = (v: number) => `${Math.round(v * 10) / 10}%`;

type ContainerSeries = { id: string; container: string; samples: HistoryPoint[] };


function NotFound({ id }: { id: string }) {
  return <div className="panel not-found"><h1>Service not found</h1><p>There is no service with the id &quot;{id}&quot; in services.json.</p><Link className="outline-button" href="/services"><Icon name="arrow" size={15} />Back to services</Link></div>;
}

function Containers({ apps, enabled, reload }: { apps: AppMetrics[]; enabled: boolean; reload: () => void }) {
  if (!apps.length) return null;
  return <section className="panel"><div className="panel-heading"><div><h2>Containers</h2><p>Live from Docker</p></div></div>
    <div className="ctr-list">{apps.map((a) => <div className="ctr-row" key={a.id}>
      <div className="ctr-name"><strong>{a.container}</strong><span title={a.image}>{a.image || "—"}</span></div>
      <div className="ctr-stat"><small>Uptime</small><strong>{formatDuration(a.uptimeSeconds)}</strong></div>
      <div className="ctr-stat"><small>Restarts</small><strong>{a.restartCount}</strong></div>
      <div className="ctr-stat"><small>Health</small><strong className={a.health === "healthy" ? "text-green" : a.health === "unhealthy" ? "text-bad" : "text-muted"}>{a.health}</strong></div>
      <RestartControl app={a} enabled={enabled} onRestarted={reload} />
      {a.error ? <div className="detail-error ctr-error"><Icon name="alert" size={15} />{a.error}</div> : null}
    </div>)}</div>
  </section>;
}

function Checks({ service }: { service: ServiceReport }) {
  if (!service.checks.length) return null;
  return <section className="panel"><div className="panel-heading"><div><h2>Checks</h2><p>Latest result of each configured check</p></div></div>
    <div className="chk-list">{service.checks.map((c) => <div className="chk-row" key={c.id}>
      <StatusDot status={c.status} />
      <div className="chk-name"><strong>{c.id}</strong><span>{c.error ?? (c.statusCode ? `HTTP ${c.statusCode}` : "OK")}</span></div>
      <div className="ctr-stat"><small>Latency</small><strong>{c.latencyMs !== null ? formatMs(c.latencyMs) : "—"}</strong></div>
      <div className="ctr-stat"><small>Checked</small><strong>{timeAgo(new Date(c.ts).toISOString())}</strong></div>
    </div>)}</div>
  </section>;
}

export function ServiceDetail({ id }: { id: string }) {
  const [range, setRange] = useRange("24h");
  const status = usePolling<StatusResponse>("/api/status", 15_000);
  const live = usePolling<DashboardMetrics>("/api/metrics", 15_000);
  const history = usePolling<HistoryBody>(historyUrl("service", id, range), 60_000);
  const service = status.data?.services.find((s) => s.id === id);
  const checkIds = (service?.checks ?? []).map((c) => c.id).join(",");
  const checkHistory = usePolling<HistoryBody>(checkIds ? historyUrl("check", `${id}:${checkIds.split(",")[0]}`, range) : null, 60_000);
  const logMetrics = useLogMetrics();

  const containers = useMemo(() => (history.data?.series.containers ?? []) as ContainerSeries[], [history.data]);
  const logPoints = useMemo(() => (history.data?.series.logMetrics ?? []) as HistoryPoint[], [history.data]);
  const checkPoints = useMemo(() => (checkHistory.data?.series.checks ?? []) as CheckPoint[], [checkHistory.data]);

  if (status.status === 404 || (status.data && !service)) return <NotFound id={id} />;
  if (!service) return status.error ? <div className="error-banner"><Icon name="alert" size={16} />{status.error}</div> : <Loading text="Loading service…" />;

  const apps = (live.data?.apps ?? []).filter((a) => a.serviceId === id);
  const from = history.data?.from ?? Date.now() - 86_400_000;
  const to = history.data?.to ?? Date.now();
  const single = containers.length <= 1;
  const label = (c: ContainerSeries) => (single ? "" : c.container);
  const cpu: Series[] = containers.map((c) => ({ key: c.id, label: label(c) || "CPU", data: field(c.samples, "cpu") }));
  const mem: Series[] = containers.map((c) => ({ key: c.id, label: label(c) || "Memory", color: single ? "var(--green)" : undefined, data: field(c.samples, "mem") }));
  const memLimit = containers.length === 1 ? lastValue(containers[0].samples, "memLimit") : null;
  const latency = checkPoints.map((p) => ({ ts: p.ts, value: p.avgLatencyMs }));
  const req = field(logPoints, "reqPerMin");
  const err = field(logPoints, "errorRate", 100);
  const p95 = field(logPoints, "p95Ms");
  const hasLogs = hasData(req) || hasData(err) || hasData(p95);
  const logApps = apps.length ? apps : service.containers.map((c) => ({ id: c.id, container: c.container }));

  return <>
    <div className="page-heading"><div><p className="eyebrow"><Link href="/services">Services</Link></p><h1 className="svc-title"><StatusDot pulse size={13} status={service.status} />{service.name}</h1>
      <div className="svc-badges">{([["24 h", service.uptime.h24], ["7 d", service.uptime.d7], ["30 d", service.uptime.d30]] as const).map(([l, v]) => <span key={l}><small>{l}</small><UptimeBadge percent={v} /></span>)}{service.uptimeSource ? <small className="text-muted">measured by {service.uptimeSource}</small> : null}</div></div>
      <div className="heading-actions"><Link className="outline-button" href={`/services/${encodeURIComponent(id)}/edit`}><Icon name="settings" size={15} />Edit</Link><RangePicker onChange={setRange} value={range} /></div></div>
    {history.error ? <div className="error-banner"><Icon name="alert" size={16} />{history.error}</div> : null}

    <div className="chart-grid">
      {checkIds ? <ChartPanel title="Response time" sub={`Check “${checkIds.split(",")[0]}”${checkIds.includes(",") ? " (first of several)" : ""}`}>
        <TimeSeriesChart area from={checkHistory.data?.from ?? from} series={[{ key: "lat", label: "Response time", data: latency }]} to={checkHistory.data?.to ?? to} yFormat={formatMs} />
        <div className="chart-uptime"><UptimeBars bars={toUptimeDays(service.uptimeBars)} /></div>
      </ChartPanel> : <ChartPanel title="Uptime" sub="Last 90 days, from container samples (no checks configured)"><UptimeBars bars={toUptimeDays(service.uptimeBars)} /></ChartPanel>}
      <ChartPanel title="CPU" sub="Per container"><TimeSeriesChart from={from} series={cpu} to={to} yFormat={pct} /></ChartPanel>
      <ChartPanel title="Memory" sub={memLimit ? `Limit ${formatBytes(memLimit)}` : "Per container"}><TimeSeriesChart from={from} series={mem} threshold={memLimit ? { value: memLimit, label: "limit" } : undefined} to={to} yFormat={(v) => formatBytes(v, 0)} /></ChartPanel>
      {hasLogs ? <>
        <ChartPanel title="Requests per minute"><TimeSeriesChart area from={from} series={[{ key: "req", label: "Requests / min", data: req }]} to={to} yFormat={(v) => String(Math.round(v * 10) / 10)} /></ChartPanel>
        <ChartPanel title="Error rate" sub="Share of 5xx responses"><TimeSeriesChart from={from} series={[{ key: "err", label: "Error rate", color: "#d9534f", data: err }]} to={to} yFormat={pct} /></ChartPanel>
        <ChartPanel title="p95 latency"><TimeSeriesChart from={from} series={[{ key: "p95", label: "p95", color: "var(--orange)", data: p95 }]} to={to} yFormat={formatMs} /></ChartPanel>
      </> : null}
    </div>
    {!hasLogs && history.data ? <p className="chart-note">No request metrics for this service: it has no container writing request lines that Obsy can read.</p> : null}

    <Containers apps={apps} enabled={live.data?.restartEnabled ?? false} reload={() => { live.reload(); status.reload(); }} />
    <Checks service={service} />

    <section className="panel"><div className="panel-heading"><div><h2>Logs</h2><p>Request metrics over the last 15 minutes</p></div></div>
      {logApps.map((a) => <CardLogMetrics appId={a.id} key={a.id} state={logMetrics} />)}
      <div className="log-links">{logApps.map((a) => <Link className="outline-button" href={containerLogsHref(a.id)} key={a.id}><Icon name="logs" size={15} />{logApps.length > 1 ? `Logs: ${a.container}` : "Open logs"}<Icon name="arrow" size={15} /></Link>)}</div>
    </section>
  </>;
}
