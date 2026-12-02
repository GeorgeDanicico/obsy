"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import type { InstanceView, MetricDefinition, RuleView } from "@/lib/alerts";
import { Icon } from "@/app/components/icons";
import { durationError, formatValue, thresholdError, write, type AlertsBody } from "./api";
import { SeverityChip, StateChip, Toggle } from "./chips";

/** One row of the table: a rule seen from one group (the host, one service, or the custom rules). */
type Row = { key: string; rule: RuleView; instances: InstanceView[]; override: { service?: string }; custom: boolean };
type Group = { id: string; title: string; subtitle?: string; rows: Row[] };

export function buildGroups(body: AlertsBody): Group[] {
  const groups: Group[] = [];
  const defaults = body.rules.filter((rule) => rule.source === "default");
  const host = defaults.flatMap((rule) => {
    const instances = rule.instances.filter((instance) => instance.serviceId === undefined);
    return instances.length ? [{ key: rule.id, rule, instances, override: {}, custom: false }] : [];
  });
  if (host.length) groups.push({ id: "host", title: "Host", rows: host });
  for (const service of body.services) {
    const rows = defaults.flatMap((rule) => {
      const instances = rule.instances.filter((instance) => instance.serviceId === service.id);
      return instances.length ? [{ key: `${rule.id}@${service.id}`, rule, instances, override: { service: service.id }, custom: false }] : [];
    });
    if (rows.length) groups.push({ id: service.id, title: service.name, rows });
  }
  const custom = body.rules.filter((rule) => rule.source === "custom").map((rule) => ({ key: rule.id, rule, instances: rule.instances, override: {}, custom: true }));
  groups.push({ id: "custom", title: "Custom", subtitle: custom.length ? undefined : "No custom rules yet. Use Add rule below.", rows: custom });
  return groups;
}

const metricOf = (catalogue: MetricDefinition[], id: string) => catalogue.find((metric) => metric.id === id)!;

function RuleRow({ body, row, onChanged }: { body: AlertsBody; row: Row; onChanged: () => void }) {
  const { rule, instances } = row;
  const metric = metricOf(body.catalogue, rule.metric);
  const lead = instances[0];
  const enabled = instances.some((instance) => instance.enabled);
  const overridden = (body.config.overrides ?? []).some((o) => o.rule === rule.id && o.service === row.override.service && (o.threshold !== undefined || o.for !== undefined));
  const canEditThreshold = rule.thresholdEditable && !metric.boolean;

  const [editing, setEditing] = useState(false);
  const [threshold, setThreshold] = useState("");
  const [duration, setDuration] = useState("");
  const [errors, setErrors] = useState<{ threshold?: string; duration?: string; server?: string }>({});
  const [busy, setBusy] = useState(false);

  function startEdit() {
    setThreshold(String(lead.threshold));
    setDuration(lead.for ?? "");
    setErrors({});
    setEditing(true);
  }

  async function send(request: Promise<{ ok: true } | { ok: false; error: string; errors: string[] }>) {
    setBusy(true);
    const result = await request;
    setBusy(false);
    if (!result.ok) {
      setErrors({ server: result.errors[0] ?? result.error });
      return false;
    }
    setErrors({});
    onChanged();
    return true;
  }

  const overrideCall = (patch: object) => write(`/api/alerts/rules/${encodeURIComponent(rule.id)}/override`, "POST", "alerts-override", { ...row.override, ...patch });

  async function save() {
    const next = {
      threshold: canEditThreshold ? thresholdError(threshold, metric) ?? undefined : undefined,
      // Empty: a custom rule fires immediately; a default rule goes back to its default (immediately for host disk, restarts, TLS…).
      duration: durationError(duration, true) ?? undefined,
    };
    if (next.threshold || next.duration) return setErrors(next);
    let ok: boolean;
    if (row.custom) {
      const stored = (body.config.rules ?? []).find((r) => r.id === rule.id);
      if (!stored) return setErrors({ server: "The rule was removed" });
      const value = canEditThreshold ? Number(threshold) : (stored.above ?? stored.below)!;
      ok = await send(write("/api/alerts/rules", "POST", "alerts-rule", { ...stored, ...(stored.above !== undefined ? { above: value } : { below: value }), for: duration.trim() || null }));
    } else {
      ok = await send(overrideCall({ ...(canEditThreshold ? { threshold: Number(threshold) } : {}), for: duration.trim() || null }));
    }
    if (ok) setEditing(false);
  }

  const condition = metric.boolean ? `${metric.label} is 0` : `${metric.label} ${lead.comparison} ${formatValue(lead.threshold, metric.unit)}`;
  const severity = lead.severity;

  return <div className={`al-rule${enabled ? "" : " is-off"}`}>
    <div className="al-rule-top">
      <Toggle disabled={busy} label={`${enabled ? "Disable" : "Enable"} ${rule.name}`} on={enabled} onChange={(next) => void send(overrideCall({ enabled: next }))} />
      <div className="al-rule-name">
        <strong>{rule.name}</strong>
        <span>{condition}{lead.for ? ` for ${lead.for}` : " (immediately)"}{row.custom && rule.service ? ` · ${body.services.find((s) => s.id === rule.service)?.name ?? rule.service}` : ""}{row.custom && !rule.service && metric.scope !== "host" ? " · all services" : ""}</span>
      </div>
      <SeverityChip severity={severity} />
      <div className="al-rule-actions">
        {overridden ? <span className="al-chip al-custom" title="Changed from the default">edited</span> : null}
        {!editing && (canEditThreshold || rule.source === "default" || row.custom) ? <button className="outline-button" onClick={startEdit} type="button">Edit</button> : null}
        {overridden && !editing ? <button className="text-button" disabled={busy} onClick={() => void send(overrideCall({ threshold: null, for: null }))} type="button">Reset to default</button> : null}
        {row.custom ? <button aria-label={`Delete ${rule.name}`} className="text-button al-danger" disabled={busy} onClick={() => { if (window.confirm(`Delete the rule "${rule.name}"?`)) void send(write(`/api/alerts/rules/${encodeURIComponent(rule.id)}`, "DELETE", "alerts-rule")); }} type="button">Delete</button> : null}
      </div>
    </div>
    {editing ? <form className="al-edit" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      {canEditThreshold ? <label className="al-field"><span>Threshold{metric.unit ? ` (${metric.unit})` : ""}</span>
        <input aria-invalid={Boolean(errors.threshold)} inputMode="decimal" onChange={(event) => setThreshold(event.target.value)} value={threshold} />
        {errors.threshold ? <em>{errors.threshold}</em> : null}</label> : null}
      <label className="al-field"><span>For</span>
        <input aria-invalid={Boolean(errors.duration)} onChange={(event) => setDuration(event.target.value)} placeholder={row.custom ? "immediately" : "default"} value={duration} />
        {errors.duration ? <em>{errors.duration}</em> : null}</label>
      <div className="al-edit-buttons"><button className="outline-button" disabled={busy} type="submit">Save</button><button className="text-button" onClick={() => { setEditing(false); setErrors({}); }} type="button">Cancel</button></div>
    </form> : null}
    {errors.server ? <div className="detail-error al-inline-error"><Icon name="alert" size={15} />{errors.server}</div> : null}
    <div className="al-targets">{instances.map((instance) => <span className="al-target" key={instance.target} title={`${instance.targetLabel}${instance.value !== null ? ` · now ${formatValue(instance.value, instance.unit)}` : ""}`}>
      <Link href={instance.link}>{instances.length > 1 || row.custom || !row.override.service ? instance.targetLabel : "this service"}</Link>
      <StateChip disabled={!instance.enabled} muted={instance.muted} state={instance.state} />
    </span>)}</div>
  </div>;
}

export function RulesTable({ body, onChanged }: { body: AlertsBody; onChanged: () => void }) {
  const groups = useMemo(() => buildGroups(body), [body]);
  return <section aria-label="Rules" className="al-groups">
    {groups.map((group) => <div className="panel al-panel" key={group.id}>
      <div className="panel-heading"><div><h2>{group.title}</h2><p>{group.subtitle ?? `${group.rows.length} ${group.rows.length === 1 ? "rule" : "rules"}`}</p></div></div>
      <div className="al-rule-list">{group.rows.map((row) => <RuleRow body={body} key={row.key} onChanged={onChanged} row={row} />)}</div>
    </div>)}
  </section>;
}
