"use client";

import Link from "next/link";
import { useState } from "react";
import { formatSpan } from "@/app/components/format";
import { Icon } from "@/app/components/icons";
import { formatValue, write, type AlertsBody } from "./api";
import { AckButton, AckChip, SeverityChip, StateChip } from "./chips";

const MUTES = [["1h", "Mute 1 hour"], ["8h", "Mute 8 hours"], ["24h", "Mute 24 hours"], ["resolved", "Mute until resolved"]] as const;

export function ActiveAlerts({ body, onChanged }: { body: AlertsBody; onChanged: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const { active, config } = body;

  async function mute(alert: AlertsBody["active"][number], duration: string) {
    setError(null);
    const result = await write("/api/alerts/mutes", "POST", "alerts-mute", { rule: alert.ruleId, service: alert.serviceId ?? "host", duration });
    if (!result.ok) setError(result.error);
    onChanged();
  }
  async function unmute(scope: { rule?: string; service?: string }) {
    setError(null);
    const result = await write("/api/alerts/mutes", "DELETE", "alerts-mute", scope);
    if (!result.ok) setError(result.error);
    onChanged();
  }

  const mutes = config.mutes ?? [];
  const ruleName = (id: string) => body.rules.find((rule) => rule.id === id)?.name ?? id;
  const serviceName = (id: string) => body.services.find((service) => service.id === id)?.name ?? id;

  return <section className="panel al-panel" aria-label="Active alerts">
    <div className="panel-heading"><div><h2>Active alerts</h2><p>{active.length ? `${active.length} pending or firing` : "Nothing is firing"}</p></div></div>
    {error ? <div className="detail-error al-inline-error"><Icon name="alert" size={15} />{error}</div> : null}
    {active.length === 0
      ? <div className="al-empty"><Icon name="check" size={16} />All clear. Rules are being checked every 15 seconds.</div>
      : <div className="al-active-list">{active.map((alert) => <div className={`al-active al-active-${alert.severity}`} key={`${alert.ruleId} ${alert.target}`}>
        <div className="al-active-main">
          <div className="al-active-title"><SeverityChip severity={alert.severity} /><strong>{alert.ruleName}</strong><StateChip muted={alert.muted} state={alert.state} />{alert.ackedAt !== null ? <AckChip ackedAt={alert.ackedAt} ackedBy={alert.ackedBy} /> : null}</div>
          <div className="al-active-target"><Link href={alert.link}>{alert.targetLabel}</Link></div>
          <div className="al-active-meta">
            {alert.value !== null && alert.threshold !== null ? <span>{formatValue(alert.value, alert.unit)} <small>vs {alert.comparison} {formatValue(alert.threshold, alert.unit)}</small></span> : null}
            <span>since {new Date(alert.startedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} <small>({formatSpan(alert.durationMs)})</small></span>
          </div>
        </div>
        <div className="al-active-actions">
          {alert.state === "firing" && alert.ackedAt === null && alert.eventId ? <AckButton eventId={alert.eventId} label={`Acknowledge ${alert.ruleName} on ${alert.targetLabel}`} onDone={onChanged} /> : null}
          {alert.muted
            ? <button className="outline-button" onClick={() => void unmute({ rule: alert.ruleId, service: alert.serviceId ?? "host" })} type="button">Unmute</button>
            : <select aria-label={`Mute ${alert.ruleName} on ${alert.targetLabel}`} className="al-select" onChange={(event) => { if (event.target.value) void mute(alert, event.target.value); event.target.value = ""; }} value="">
              <option value="">Mute…</option>
              {MUTES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>}
          <Link className="outline-button" href={alert.link}>Open<Icon name="arrow" size={13} /></Link>
        </div>
      </div>)}</div>}
    {mutes.length ? <div className="al-mutes"><h3>Muted</h3>{mutes.map((mute, index) => <div className="al-mute" key={index}>
      <span>{mute.rule ? ruleName(mute.rule) : "All rules"} · {mute.service ? (mute.service === "host" ? "Host" : serviceName(mute.service)) : "everything"}</span>
      <small>{mute.until ? `until ${new Date(mute.until).toLocaleString([], { hour: "2-digit", minute: "2-digit", day: "numeric", month: "short" })}` : "until resolved"}</small>
      <button className="text-button" onClick={() => void unmute({ ...(mute.rule ? { rule: mute.rule } : {}), ...(mute.service ? { service: mute.service } : {}) })} type="button">Unmute</button>
    </div>)}</div> : null}
  </section>;
}
