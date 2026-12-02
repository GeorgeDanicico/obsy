"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Icon } from "@/app/components/icons";
import type { Service } from "@/lib/config/types";
import { validateService, type WriteResult } from "./api";
import { ACCENTS, ROLES, availableContainers, errorsFor, mapErrors, newCheck, toService, withName, type CheckForm, type FieldErrors, type FormValues } from "./form-model";

export const HOST_HINT = "From the Obsy container: the container's name for a service on a Docker network Obsy shares; host.docker.internal only for ports published on all interfaces, not on 127.0.0.1.";
const VALIDATE_DELAY_MS = 400;

type Props = {
  mode: "create" | "edit";
  initial: FormValues;
  /** Ids of the other services (for the auto-slug). */
  takenIds: string[];
  /** Edit: the id being replaced (validated as a replacement). */
  replaceId?: string;
  /** Running container names to pick from. */
  known: string[];
  save: (service: Service) => Promise<WriteResult<unknown>>;
  cancelHref: string;
  onReload?: () => void;
};

function Field({ label, hint, errors, className = "", children }: { label: string; hint?: string; errors?: string[]; className?: string; children: ReactNode }) {
  return <label className={`logs-field sf-field ${className}`}><span>{label}</span>{children}
    {errors?.length ? <span className="sf-error" role="alert">{errors.join(" · ")}</span> : hint ? <span className="sf-hint">{hint}</span> : null}</label>;
}

function CheckEditor({ check, index, errors, onChange, onRemove }: { check: CheckForm; index: number; errors: FieldErrors; onChange: (patch: Partial<CheckForm>) => void; onRemove: () => void }) {
  const e = (field: string) => errorsFor(errors, `checks.${index}.${field}`);
  const bad = (field: string) => (e(field).length ? true : undefined);
  const http = check.type === "http";
  return <div className="sf-card">
    <div className="sf-card-head"><strong>{http ? "HTTP check" : "TCP check"}</strong>{check.id ? <code>{check.id}</code> : null}
      <button className="outline-button" onClick={onRemove} type="button">Remove</button></div>
    {errorsFor(errors, `checks.${index}`).length ? <div className="sf-error" role="alert">{errorsFor(errors, `checks.${index}`).join(" · ")}</div> : null}
    <div className="sf-grid">
      {http ? <>
        <Field className="sf-wide" label="URL" errors={e("url")} hint={HOST_HINT}><input aria-invalid={bad("url")} className="mono" inputMode="url" onChange={(ev) => onChange({ url: ev.target.value })} placeholder="http://host.docker.internal:3000/health" value={check.url} /></Field>
        <Field label="Method" errors={e("method")}><select onChange={(ev) => onChange({ method: ev.target.value as "GET" | "HEAD" })} value={check.method}><option>GET</option><option>HEAD</option></select></Field>
      </> : <>
        <Field label="Host" errors={e("host")} hint="Use host.docker.internal for the VPS."><input aria-invalid={bad("host")} className="mono" onChange={(ev) => onChange({ host: ev.target.value })} placeholder="host.docker.internal" value={check.host} /></Field>
        <Field label="Port" errors={e("port")}><input aria-invalid={bad("port")} inputMode="numeric" onChange={(ev) => onChange({ port: ev.target.value })} placeholder="5432" value={check.port} /></Field>
      </>}
      <Field label="Interval" errors={e("interval")} hint="Default 60s, at least 10s"><input aria-invalid={bad("interval")} onChange={(ev) => onChange({ interval: ev.target.value })} placeholder="60s" value={check.interval} /></Field>
      <Field label="Timeout" errors={e("timeout")} hint="Default 5s, below the interval"><input aria-invalid={bad("timeout")} onChange={(ev) => onChange({ timeout: ev.target.value })} placeholder="5s" value={check.timeout} /></Field>
      {http ? <>
        <Field label="Expected status (from)" errors={e("expect.status")} hint="Default 200 to 299"><input aria-invalid={bad("expect.status")} inputMode="numeric" onChange={(ev) => onChange({ statusMin: ev.target.value })} placeholder="200" value={check.statusMin} /></Field>
        <Field label="Expected status (to)"><input aria-invalid={bad("expect.status")} inputMode="numeric" onChange={(ev) => onChange({ statusMax: ev.target.value })} placeholder="299" value={check.statusMax} /></Field>
        <Field label="Max response (ms)" errors={e("expect.maxResponseMs")} hint="Slower responses count as degraded"><input aria-invalid={bad("expect.maxResponseMs")} inputMode="numeric" onChange={(ev) => onChange({ maxResponseMs: ev.target.value })} placeholder="no limit" value={check.maxResponseMs} /></Field>
        <Field label="Body contains" errors={e("expect.bodyContains")}><input aria-invalid={bad("expect.bodyContains")} onChange={(ev) => onChange({ bodyContains: ev.target.value })} placeholder="optional text" value={check.bodyContains} /></Field>
      </> : null}
    </div>
  </div>;
}

export function ServiceForm({ mode, initial, takenIds, replaceId, known, save, cancelHref, onReload }: Props) {
  const [values, setValues] = useState<FormValues>(initial);
  const [validation, setValidation] = useState<{ state: "idle" | "checking" | "done"; errors: string[]; failure?: string }>({ state: "idle", errors: [] });
  const [submit, setSubmit] = useState<{ phase: "idle" | "saving" | "saved"; conflict?: string; error?: string; serverErrors?: string[] }>({ phase: "idle" });
  const [pickContainer, setPickContainer] = useState("");
  const locked = mode === "edit";
  const dirty = useMemo(() => JSON.stringify(values) !== JSON.stringify(initial), [values, initial]);
  const service = useMemo(() => toService(values), [values]);
  const serviceKey = JSON.stringify(service);
  const latest = useRef(service);
  latest.current = service;

  useEffect(() => {
    setValidation((v) => ({ ...v, state: "checking" }));
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      validateService(latest.current, replaceId, controller.signal)
        .then((errors) => setValidation({ state: "done", errors }))
        .catch((error: unknown) => { if (!controller.signal.aborted) setValidation({ state: "done", errors: [], failure: error instanceof Error ? error.message : "Validation failed" }); });
    }, VALIDATE_DELAY_MS);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [serviceKey, replaceId]);

  const shownErrors = submit.serverErrors ?? validation.errors;
  const errors = useMemo(() => mapErrors(dirty || mode === "edit" || submit.serverErrors ? shownErrors : []), [shownErrors, dirty, mode, submit.serverErrors]);
  const e = (key: string) => errorsFor(errors, key);
  const update = (patch: Partial<FormValues>) => { setValues((v) => ({ ...v, ...patch })); setSubmit((s) => (s.phase === "saving" ? s : { phase: "idle", conflict: s.conflict })); };
  const updateCheck = (index: number, patch: Partial<CheckForm>) => update({ checks: values.checks.map((c, i) => (i === index ? { ...c, ...patch } : c)) });
  const choices = availableContainers(known, values);
  const canSave = validation.state === "done" && !validation.failure && validation.errors.length === 0 && submit.phase === "idle" && !submit.conflict && values.name.trim() !== "";

  function addContainer(name: string) {
    const trimmed = name.trim();
    if (!trimmed || values.containers.some((c) => c.name === trimmed)) return;
    update({ containers: [...values.containers, { name: trimmed, role: /worker|queue|job/i.test(trimmed) ? "worker" : "web" }] });
    setPickContainer("");
  }

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!canSave) return;
    setSubmit({ phase: "saving" });
    const result = await save(service);
    if (result.kind === "ok") setSubmit({ phase: "saved" });
    else if (result.kind === "conflict") setSubmit({ phase: "idle", conflict: result.message });
    else if (result.kind === "invalid") setSubmit({ phase: "idle", serverErrors: result.errors });
    else setSubmit({ phase: "idle", error: result.message });
  }

  return <form className="sf" onSubmit={(ev) => void onSubmit(ev)} noValidate>
    {submit.conflict ? <div className="error-banner sf-banner"><Icon name="alert" size={16} /><span>{submit.conflict} Your changes here are not saved.</span><button className="outline-button" onClick={onReload} type="button"><Icon name="refresh" size={14} />Reload (discards your edits)</button></div> : null}
    {submit.error ? <div className="error-banner" role="alert"><Icon name="alert" size={16} />{submit.error}</div> : null}
    {validation.failure ? <div className="error-banner"><Icon name="alert" size={16} />{validation.failure}</div> : null}
    {errors.general.length ? <div className="error-banner" role="alert"><Icon name="alert" size={16} />{errors.general.join(" · ")}</div> : null}

    <section className="panel"><div className="panel-heading"><div><h2>Service</h2><p>How it appears across Obsy.</p></div></div>
      <div className="sf-grid">
        <Field label="Name" errors={e("name")}><input aria-invalid={e("name").length ? true : undefined} autoFocus={mode === "create"} onChange={(ev) => setValues((v) => withName(v, ev.target.value, takenIds, locked))} placeholder="Expense Tracker" value={values.name} /></Field>
        <Field label="Id" errors={e("id")} hint={locked ? "The id cannot be changed after creation." : "Used in the URL. Follows the name until you edit it."}>
          <input aria-invalid={e("id").length ? true : undefined} className="mono" disabled={locked} onChange={(ev) => update({ id: ev.target.value, idEdited: true })} value={values.id} /></Field>
        <div className="logs-field sf-field"><span>Accent</span>
          <div className="sf-accents" role="radiogroup" aria-label="Accent">
            <button aria-checked={values.accent === ""} className={`sf-swatch none ${values.accent === "" ? "on" : ""}`} onClick={() => update({ accent: "" })} role="radio" title="Default" type="button">–</button>
            {ACCENTS.map((a) => <button aria-checked={values.accent === a} aria-label={a} className={`sf-swatch avatar-${a} ${values.accent === a ? "on" : ""}`} key={a} onClick={() => update({ accent: a })} role="radio" title={a} type="button" />)}
          </div>{e("accent").length ? <span className="sf-error">{e("accent").join(" · ")}</span> : null}</div>
        <Field label="Port (optional)" errors={e("port")} hint="Shown next to the service; the port it is published on."><input aria-invalid={e("port").length ? true : undefined} inputMode="numeric" onChange={(ev) => update({ port: ev.target.value })} placeholder="3000" value={values.port} /></Field>
      </div>
    </section>

    <section className="panel"><div className="panel-heading"><div><h2>Containers</h2><p>Docker containers that belong to this service. Workers also report heartbeats.</p></div></div>
      {values.containers.length ? <div className="sf-list">{values.containers.map((c, i) => <div className="sf-row" key={c.name}>
        <div className="sf-row-name"><strong>{c.name}</strong>{e(`containers.${i}.name`).length ? <span className="sf-error">{e(`containers.${i}.name`).join(" · ")}</span> : null}</div>
        <select aria-label={`Role of ${c.name}`} onChange={(ev) => update({ containers: values.containers.map((x, j) => (j === i ? { ...x, role: ev.target.value as typeof c.role } : x)) })} value={c.role}>{ROLES.map((r) => <option key={r}>{r}</option>)}</select>
        <button aria-label={`Remove ${c.name}`} className="outline-button" onClick={() => update({ containers: values.containers.filter((_, j) => j !== i) })} type="button">Remove</button>
      </div>)}</div> : <p className="sf-empty">No containers. Add one, or rely on checks only.</p>}
      <div className="sf-add">
        <input aria-label="Container name" className="mono" list="sf-running" onChange={(ev) => setPickContainer(ev.target.value)} onKeyDown={(ev) => { if (ev.key === "Enter") { ev.preventDefault(); addContainer(pickContainer); } }} placeholder={choices.length ? "Pick a running container or type a name" : "Container name"} value={pickContainer} />
        <datalist id="sf-running">{choices.map((n) => <option key={n} value={n} />)}</datalist>
        <button className="outline-button" disabled={!pickContainer.trim()} onClick={() => addContainer(pickContainer)} type="button"><Icon name="box" size={14} />Add container</button>
      </div>
    </section>

    <section className="panel"><div className="panel-heading"><div><h2>Checks</h2><p>Obsy probes these on a schedule and records uptime and response time. {HOST_HINT}</p></div></div>
      <div className="sf-list">{values.checks.map((c, i) => <CheckEditor check={c} errors={errors} index={i} key={c.key} onChange={(patch) => updateCheck(i, patch)} onRemove={() => update({ checks: values.checks.filter((_, j) => j !== i) })} />)}</div>
      {!values.checks.length ? <p className="sf-empty">No checks yet.</p> : null}
      <div className="sf-add"><button className="outline-button" onClick={() => update({ checks: [...values.checks, newCheck("http")] })} type="button"><Icon name="external" size={14} />Add HTTP check</button>
        <button className="outline-button" onClick={() => update({ checks: [...values.checks, newCheck("tcp")] })} type="button"><Icon name="network" size={14} />Add TCP check</button></div>
    </section>

    <section className="panel"><label className="sf-toggle"><input checked={values.requestMetrics} onChange={(ev) => update({ requestMetrics: ev.target.checked })} type="checkbox" /><span><strong>Log request metrics</strong><small>Read request lines from the containers&apos; logs for requests per minute, error rate and p95 latency.</small></span></label></section>

    <div className="sf-actions">
      <span className="sf-status">{submit.phase === "saving" ? "Saving…" : submit.phase === "saved" ? "Saved" : validation.state === "checking" ? "Checking…" : validation.errors.length ? `${validation.errors.length} problem${validation.errors.length === 1 ? "" : "s"} to fix` : validation.state === "done" && !validation.failure ? "Looks good" : ""}</span>
      <Link className="outline-button" href={cancelHref}>Cancel</Link>
      <button className="primary-button" disabled={!canSave} type="submit">{mode === "create" ? "Add service" : "Save changes"}</button>
    </div>
  </form>;
}
