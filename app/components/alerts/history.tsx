"use client";

import { splitAiMessage } from "@/lib/alerts/integrations";
import { formatSpan } from "@/app/components/format";
import { formatValue, type AlertsBody } from "./api";
import { AckButton, AckChip, SeverityChip, TestBadge } from "./chips";

const time = (ms: number) => new Date(ms).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

export type HistoryFilters = { service: string; state: string; showTests: boolean };

export function IncidentHistory({ body, filters, onFilters, onChanged }: { body: AlertsBody; filters: HistoryFilters; onFilters: (next: HistoryFilters) => void; onChanged: () => void }) {
  const metricUnit = (ruleId: string) => body.rules.find((rule) => rule.id === ruleId)?.unit ?? "";
  return <section className="panel al-panel" aria-label="Incident history">
    <div className="panel-heading al-history-head">
      <div><h2>Incident history</h2><p>The last {body.events.length} alert events</p></div>
      <div className="al-filters">
        <label className="al-field"><span>Service</span><select onChange={(event) => onFilters({ ...filters, service: event.target.value })} value={filters.service}><option value="">All</option>{body.services.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
        <label className="al-field"><span>State</span><select onChange={(event) => onFilters({ ...filters, state: event.target.value })} value={filters.state}><option value="">All</option><option value="firing">Firing</option><option value="resolved">Resolved</option></select></label>
        <label className="al-check"><input checked={filters.showTests} onChange={(event) => onFilters({ ...filters, showTests: event.target.checked })} type="checkbox" />Show tests</label>
      </div>
    </div>
    {body.eventsError ? <div className="detail-error">{body.eventsError}</div> : null}
    {body.events.length === 0 ? <div className="al-empty">No alert events{filters.service || filters.state || !filters.showTests ? " match these filters" : " yet"}.</div> : <div className="al-history">
      <div className="al-history-row al-history-header"><span>Alert</span><span>Started</span><span>Duration</span><span>Resolved</span><span>State</span></div>
      {body.events.map((event) => { const ai = event.source === "ai" ? splitAiMessage(event.message) : null; return <div className="al-history-row" key={event.id}>
        <div className="al-h-main"><div><SeverityChip severity={event.severity} /> {ai ? <span className="ai-badge">AI</span> : null}{event.test ? <TestBadge /> : null}<strong>{ai ? ai.title : event.ruleName}</strong></div><span>{event.targetLabel}{ai?.message ? ` · ${ai.message}` : ""}{event.value !== null && event.threshold !== null ? ` · ${formatValue(event.value, metricUnit(event.ruleId))} vs ${formatValue(event.threshold, metricUnit(event.ruleId))}` : ""}</span>{event.ackedAt !== null || (event.state === "firing" && event.ackedAt === null) ? <div className="al-h-ack">{event.ackedAt !== null ? <AckChip ackSource={event.ackSource} ackedAt={event.ackedAt} ackedBy={event.ackedBy} withTime /> : <AckButton eventId={event.id} label={`Acknowledge ${event.ruleName} on ${event.targetLabel}`} onDone={onChanged} />}</div> : null}</div>
        <span data-label="Started">{time(event.startedAt)}</span>
        <span data-label="Duration">{formatSpan((event.resolvedAt ?? body.now) - event.startedAt)}{event.resolvedAt === null ? "+" : ""}</span>
        <span data-label="Resolved">{event.resolvedAt === null ? "—" : time(event.resolvedAt)}</span>
        <span className={`al-chip ${event.state === "firing" ? "al-firing" : "al-ok"}`}>{event.state}</span>
      </div>; })}
    </div>}
  </section>;
}
