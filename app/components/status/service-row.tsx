import Link from "next/link";
import type { ServiceReport } from "@/lib/status/types";
import { StatusDot, UptimeBadge, UptimeBars, type UptimeDay } from "../charts";
import { formatBytes, formatPercent } from "../format";
import { Sparkline } from "../sparkline";

export function toUptimeDays(bars: ServiceReport["uptimeBars"]): UptimeDay[] {
  return bars.map((b) => ({ day: Date.parse(`${b.day}T00:00:00Z`), total: b.total, ok: b.ok, percent: b.percent }));
}

/** CPU (sum, %) and memory (sum, bytes) of a service's containers right now; null when none report. */
export function usageNow(service: ServiceReport) {
  const live = service.containers.filter((c) => c.cpu !== null || c.memory !== null);
  if (!live.length) return null;
  return { cpu: live.reduce((t, c) => t + (c.cpu ?? 0), 0), memory: live.reduce((t, c) => t + (c.memory ?? 0), 0) };
}

export function Usage({ service }: { service: ServiceReport }) {
  const usage = usageNow(service);
  return usage ? <span className="svc-usage"><span>CPU <strong>{formatPercent(usage.cpu)}</strong></span><span>Mem <strong>{formatBytes(usage.memory)}</strong></span></span> : <span className="svc-usage text-muted">No container data</span>;
}

function Uptimes({ service }: { service: ServiceReport }) {
  return <div className="svc-uptimes">{([["24h", service.uptime.h24], ["7d", service.uptime.d7], ["30d", service.uptime.d30]] as const).map(([label, value]) => <span key={label}><small>{label}</small><UptimeBadge percent={value} /></span>)}</div>;
}

/** One row of the status page: status, uptime figures, 90-day strip and a trend. */
export function ServiceRow({ service }: { service: ServiceReport }) {
  const latency = service.responseTime24h.map((p) => p.avgLatencyMs).filter((v): v is number => v !== null);
  return <div className="svc-row">
    <div className="svc-head">
      <StatusDot pulse status={service.status} size={10} />
      <Link className="svc-name" href={`/services/${encodeURIComponent(service.id)}`}>{service.name}</Link>
      <Uptimes service={service} />
    </div>
    <div className="svc-bars"><UptimeBars bars={toUptimeDays(service.uptimeBars)} height={24} /></div>
    <div className="svc-trend">{latency.length > 1
      ? <><Sparkline data={latency} /><span><small>Response</small><strong>{Math.round(latency[latency.length - 1])} ms</strong></span></>
      : <Usage service={service} />}</div>
  </div>;
}
