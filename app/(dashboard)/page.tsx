"use client";

import Link from "next/link";
import { Icon } from "@/app/components/icons";
import { Loading } from "@/app/components/loading";
import { MetricCard } from "@/app/components/metric-card";
import { formatBytes, formatPercent, formatRate, timeAgo } from "@/app/components/format";
import { ServiceRow } from "@/app/components/status/service-row";
import { AlertsStrip, Banner, CollectorFooter, Incidents, SERVICES_HINT } from "@/app/components/status/overview-parts";
import { usePolling } from "@/app/components/use-polling";
import type { StatusResponse } from "@/lib/status/types";

const POLL_MS = 15_000;

export default function OverviewPage() {
  const { data, error } = usePolling<StatusResponse>("/api/status", POLL_MS);
  if (!data) return error ? <div className="error-banner"><Icon name="alert" size={16} />{error}</div> : <Loading />;
  const { host } = data;
  const points = host.history.points;
  const series = (pick: (p: (typeof points)[number]) => number | null) => points.map(pick).filter((v): v is number => v !== null);
  return <>
    <div className="page-heading"><div><p className="eyebrow">Status</p><h1>{data.hostname || "Overview"}</h1><p className="subheading">Service health, uptime and the host they run on.</p></div><div className="heading-actions"><div className="last-updated"><span className="pulse-dot" />Updated {timeAgo(data.generatedAt)}</div></div></div>
    {error ? <div className="error-banner"><Icon name="alert" size={16} />{error} Showing the last data.</div> : null}
    <Banner data={data} />
    <AlertsStrip incidents={data.incidents} />

    <section className="panel services-panel"><div className="panel-heading"><div><h2>Services</h2><p>Uptime over 24 hours, 7 and 30 days; the strip shows the last 90 days</p></div><Link className="text-button" href="/services">All services <Icon name="arrow" size={15} /></Link></div>
      {data.services.length ? <div className="svc-list">{data.services.map((s) => <ServiceRow key={s.id} service={s} />)}</div>
        : <div className="notice"><div className="notice-icon"><Icon name="settings" size={18} /></div><div><strong>No services configured yet</strong><p>{SERVICES_HINT}</p></div></div>}
    </section>

    <div className="metric-grid">
      <MetricCard icon="cpu" label="CPU usage" value={formatPercent(host.cpuPercent)} detail={`${host.cpuCores} vCPU cores · load ${host.loadAverage.toFixed(2)}`} series={series((p) => p.cpu)} tone="blue" progress={host.cpuPercent} />
      <MetricCard icon="memory" label="Memory" value={formatPercent(host.memoryPercent)} detail={`${formatBytes(host.memoryUsedBytes)} of ${formatBytes(host.memoryTotalBytes)} used`} series={series((p) => p.memory)} tone="green" progress={host.memoryPercent} />
      <MetricCard icon="network" label="Network" value={formatRate(host.networkRxBytesPerSecond + host.networkTxBytesPerSecond)} detail={`↓ ${formatRate(host.networkRxBytesPerSecond)}  ↑ ${formatRate(host.networkTxBytesPerSecond)}`} series={series((p) => p.network)} tone="orange" />
      <MetricCard icon="disk" label="Disk space" value={formatPercent(host.diskPercent)} detail={`${formatBytes(host.diskUsedBytes)} of ${formatBytes(host.diskTotalBytes)} used`} series={series((p) => p.disk)} tone="slate" progress={host.diskPercent} />
    </div>

    <Incidents incidents={data.incidents} services={data.services} />
    <CollectorFooter collector={data.collector} generatedAt={data.generatedAt} />
  </>;
}
