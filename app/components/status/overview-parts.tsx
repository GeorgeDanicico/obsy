import Link from "next/link";
import { splitAiMessage } from "@/lib/alerts/integrations";
import type { CollectorSummary, IncidentSummary, ServiceReport, StatusResponse } from "@/lib/status/types";
import { Icon } from "../icons";
import { fmtClock, fmtDay } from "../charts";
import { formatSpan, timeAgo } from "../format";

export function Banner({ data }: { data: StatusResponse }) {
  const bad = data.services.filter((s) => s.status === "degraded" || s.status === "down");
  const tone = data.overall === "operational" ? "ok" : data.overall === "unknown" ? "unknown" : data.overall === "down" ? "down" : "warn";
  const title = data.overall === "operational" ? "All systems operational"
    : data.overall === "unknown" ? (data.services.length ? "Waiting for the first measurements" : "No services configured")
    : `${bad.length} service${bad.length === 1 ? "" : "s"} ${data.overall === "down" ? "down or degraded" : "degraded"}`;
  return <section className={`status-banner banner-${tone}`}>
    <div className="banner-icon"><Icon name={tone === "ok" ? "check" : "alert"} size={22} /></div>
    <div className="banner-text"><strong>{title}</strong>
      {bad.length ? <span>{bad.map((s, i) => <span key={s.id}>{i ? ", " : ""}<Link href={`/services/${encodeURIComponent(s.id)}`}>{s.name}</Link> ({s.status})</span>)}</span>
        : <span>{data.counts.up} of {data.counts.services} services up</span>}</div>
  </section>;
}

export function AlertsStrip({ incidents }: { incidents: IncidentSummary[] }) {
  const firing = incidents.filter((i) => i.state === "firing");
  if (!firing.length) return null;
  return <section className="alert-strip" aria-label="Active alerts"><div className="alert-strip-title"><Icon name="alert" size={16} />{firing.length} active alert{firing.length === 1 ? "" : "s"}</div>
    {firing.map((i) => <div className="alert-strip-item" key={i.id}><strong>{i.source === "ai" ? <><span className="ai-badge">AI</span>{splitAiMessage(i.message).title}</> : i.target}</strong><span>{i.source === "ai" ? splitAiMessage(i.message).message : i.message}</span><small>since {fmtClock(i.startedAt)} · {formatSpan(Date.now() - i.startedAt)}</small></div>)}
  </section>;
}

const when = (ts: number) => (Date.now() - ts > 86_400_000 ? `${fmtDay(ts)} ${fmtClock(ts)}` : fmtClock(ts));

export function Incidents({ incidents, services }: { incidents: IncidentSummary[]; services: ServiceReport[] }) {
  const name = (target: string) => target.split(":")[0] === "host" ? "Host" : services.find((s) => s.id === target || target.startsWith(`${s.id}:`))?.name ?? target;
  return <section className="panel"><div className="panel-heading"><div><h2>Recent incidents</h2><p>The last 10 alert events</p></div></div>
    {incidents.length ? <div className="incident-list">{incidents.map((i) => {
      const firing = i.state === "firing";
      const ai = i.source === "ai" ? splitAiMessage(i.message) : null;
      return <div className="incident-row" key={i.id}>
        <span className={`ch-dot-status ${firing ? "ch-dot-down" : "ch-dot-up"}`} style={{ height: 8, width: 8 }} />
        <div className="incident-main"><strong>{ai ? <><span className="ai-badge">AI</span>{ai.title}</> : name(i.target)}</strong><span>{ai ? `${name(i.target)}${ai.message ? ` · ${ai.message}` : ""}` : i.message}</span></div>
        <div className="incident-time">{firing ? <span className="text-bad">firing · {formatSpan(Date.now() - i.startedAt)}</span> : <span>{formatSpan((i.resolvedAt ?? i.startedAt) - i.startedAt)} · resolved {when(i.resolvedAt ?? i.startedAt)}</span>}<small>started {when(i.startedAt)}</small></div>
      </div>;
    })}</div> : <div className="notice"><div className="notice-icon"><Icon name="check" size={18} /></div><div><strong>No incidents recorded</strong><p>Alert events appear here when a service goes down or an alert fires.</p></div></div>}
  </section>;
}

export function CollectorFooter({ collector, generatedAt }: { collector: CollectorSummary; generatedAt: string }) {
  const errors = [collector.store.error && `Store: ${collector.store.error}`, collector.config.error && `Config: ${collector.config.error}`, collector.config.ensureError && `Config: ${collector.config.ensureError}`].filter((e): e is string => Boolean(e));
  return <footer className="collector-foot">
    <span className={errors.length ? "foot-warn" : ""}><span className={`pulse-dot ${errors.length ? "dot-warn" : ""}`} />Collector {collector.started ? "running" : "not started"} · last snapshot {timeAgo(collector.lastSnapshotAt)} · page updated {timeAgo(generatedAt)}</span>
    {errors.map((e) => <span className="foot-warn" key={e}><Icon name="alert" size={13} />{e}</span>)}
  </footer>;
}

export const SERVICES_HINT = "Services are configured in ~/.config/obsy/services.json (the add/edit screen is coming).";
