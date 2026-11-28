"use client";

import { useState } from "react";
import type { MetricDefinition, MetricScope } from "@/lib/alerts";
import { Icon } from "@/app/components/icons";
import { durationError, thresholdError, write, type AlertsBody } from "./api";

const SCOPES: [MetricScope, string][] = [["host", "Host"], ["service", "Service"], ["container", "Container"], ["check", "Check"]];

export function AddRuleForm({ body, onChanged }: { body: AlertsBody; onChanged: () => void }) {
  const first = body.catalogue[0];
  const [open, setOpen] = useState(false);
  const [metricId, setMetricId] = useState(first.id);
  const metric: MetricDefinition = body.catalogue.find((m) => m.id === metricId) ?? first;
  const [name, setName] = useState("");
  const [service, setService] = useState("");
  const [comparison, setComparison] = useState<"above" | "below">(first.defaultComparison);
  const [threshold, setThreshold] = useState(String(first.defaultThreshold));
  const [duration, setDuration] = useState("5m");
  const [severity, setSeverity] = useState("warning");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [serverErrors, setServerErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  function pick(id: string) {
    const next = body.catalogue.find((m) => m.id === id)!;
    setMetricId(next.id);
    setComparison(next.defaultComparison);
    setThreshold(String(next.defaultThreshold));
    if (next.scope === "host") setService("");
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const found: Record<string, string> = {};
    if (!name.trim()) found.name = "Give the rule a name";
    else if (name.length > 100) found.name = "At most 100 characters";
    const thresholdProblem = metric.boolean ? null : thresholdError(threshold, metric);
    if (thresholdProblem) found.threshold = thresholdProblem;
    const durationProblem = durationError(duration, true);
    if (durationProblem) found.duration = durationProblem;
    setErrors(found);
    setServerErrors([]);
    if (Object.keys(found).length) return;

    setBusy(true);
    const value = metric.boolean ? metric.defaultThreshold : Number(threshold);
    const result = await write("/api/alerts/rules", "POST", "alerts-rule", {
      name: name.trim(),
      metric: metric.id,
      [comparison]: value,
      ...(duration.trim() ? { for: duration.trim() } : {}),
      severity,
      ...(service && metric.scope !== "host" ? { service } : {}),
    });
    setBusy(false);
    if (!result.ok) return setServerErrors(result.errors.length ? result.errors : [result.error]);
    setName("");
    setOpen(false);
    onChanged();
  }

  if (!open) return <button className="outline-button al-add" onClick={() => setOpen(true)} type="button">+ Add rule</button>;

  return <form className="panel al-panel al-form" onSubmit={(event) => void submit(event)}>
    <div className="panel-heading"><div><h2>Add rule</h2><p>{metric.description}</p></div></div>
    <div className="al-form-grid">
      <label className="al-field al-wide"><span>Name</span>
        <input aria-invalid={Boolean(errors.name)} maxLength={120} onChange={(event) => setName(event.target.value)} placeholder={`e.g. ${metric.label} too high`} value={name} />
        {errors.name ? <em>{errors.name}</em> : null}</label>
      <label className="al-field"><span>Metric</span>
        <select onChange={(event) => pick(event.target.value)} value={metricId}>
          {SCOPES.map(([scope, label]) => <optgroup key={scope} label={label}>{body.catalogue.filter((m) => m.scope === scope).map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}</optgroup>)}
        </select></label>
      {metric.scope !== "host" ? <label className="al-field"><span>Service</span>
        <select onChange={(event) => setService(event.target.value)} value={service}>
          <option value="">All services</option>
          {body.services.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select></label> : null}
      {metric.boolean
        ? <div className="al-field"><span>Condition</span><div className="al-static">{metric.label} is 0 (fails)</div></div>
        : <>
          <label className="al-field"><span>Fires when</span>
            <select onChange={(event) => setComparison(event.target.value as "above" | "below")} value={comparison}><option value="above">above</option><option value="below">below</option></select></label>
          <label className="al-field"><span>Threshold{metric.unit ? ` (${metric.unit})` : ""}</span>
            <input aria-invalid={Boolean(errors.threshold)} inputMode="decimal" onChange={(event) => setThreshold(event.target.value)} value={threshold} />
            {errors.threshold ? <em>{errors.threshold}</em> : null}</label>
        </>}
      <label className="al-field"><span>For</span>
        <input aria-invalid={Boolean(errors.duration)} onChange={(event) => setDuration(event.target.value)} placeholder="immediately" value={duration} />
        {errors.duration ? <em>{errors.duration}</em> : null}</label>
      <label className="al-field"><span>Severity</span>
        <select onChange={(event) => setSeverity(event.target.value)} value={severity}><option value="info">info</option><option value="warning">warning</option><option value="critical">critical</option></select></label>
    </div>
    {serverErrors.length ? <div className="detail-error al-inline-error"><Icon name="alert" size={15} /><span>{serverErrors.join(" · ")}</span></div> : null}
    <div className="al-edit-buttons"><button className="outline-button" disabled={busy} type="submit">Add rule</button><button className="text-button" onClick={() => setOpen(false)} type="button">Cancel</button></div>
  </form>;
}
