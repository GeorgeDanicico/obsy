"use client";

import { useState } from "react";
import { Icon } from "@/app/components/icons";
import { write, type AlertsBody } from "./api";

type TestBody = {
  results: { notifier: string; ok: boolean; error?: string }[];
  eventId?: string;
  stored?: boolean;
  kind?: string;
  telegram: { configured: boolean; enabled: boolean };
};
type Message = { tone: "ok" | "error"; text: string };

const GENERIC = "generic";
const AI = "ai";

function describe(data: TestBody, perNotifier?: boolean): Message {
  const { results, telegram } = data;
  if (perNotifier) {
    const text = results.map((r) => `${r.notifier}: ${r.ok ? "ok" : r.error ?? "failed"}`).join(" · ");
    return { tone: results.every((r) => r.ok) ? "ok" : "error", text };
  }
  const failed = results.filter((r) => !r.ok);
  if (failed.length) return { tone: "error", text: failed.map((r) => `${r.notifier}: ${r.error ?? "failed"}`).join(" · ") };
  if (!telegram.configured) return { tone: "error", text: "Telegram is not configured, so nothing was sent to your phone (the test only reached the Obsy log)." };
  if (!telegram.enabled) return { tone: "error", text: "Telegram notifications are switched off in alerts.json, so nothing was sent." };
  return { tone: "ok", text: `Sent to ${results.map((r) => r.notifier).join(", ")}. Check your phone.` };
}

/**
 * "Send test notification". Without `body` (Settings) it is a one-click generic test; with it (Alerts page) a small picker
 * lets you choose a rule or an AI event, a target and a severity, and offers "Send resolved" for the test event.
 */
export function TestNotification({ onDone, perNotifier, body }: { onDone?: () => void; perNotifier?: boolean; body?: AlertsBody }) {
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [alert, setAlert] = useState(GENERIC);
  const [target, setTarget] = useState("");
  const [severity, setSeverity] = useState("");
  const [message, setMessage] = useState<Message | null>(null);
  const [firing, setFiring] = useState<{ eventId: string; payload: Record<string, unknown> } | null>(null);

  const rule = body?.rules.find((r) => r.id === alert);
  const targets = alert === AI ? [...(body?.services ?? []).map((s) => ({ value: s.id, label: s.name }))] : (rule?.instances ?? []).map((i) => ({ value: i.target, label: i.targetLabel }));

  async function send(kind: "firing" | "resolved") {
    setBusy(true);
    setMessage(null);
    let payload: Record<string, unknown> | undefined;
    if (kind === "resolved") payload = { ...firing?.payload, kind: "resolved", eventId: firing?.eventId };
    else if (body) {
      payload = {};
      if (alert === AI) payload.source = "ai";
      else if (alert !== GENERIC) payload.ruleId = alert;
      if (alert !== GENERIC && target) payload.target = target;
      if (severity) payload.severity = severity;
    }
    const result = await write<TestBody>("/api/alerts/test", "POST", "alerts-test", payload);
    setBusy(false);
    onDone?.();
    if (!result.ok) {
      if (kind === "resolved") setFiring(null); // already resolved or unknown: pressing again would only repeat the error
      return setMessage({ tone: "error", text: result.error });
    }
    setFiring(kind === "firing" && body && result.data.eventId && result.data.stored ? { eventId: result.data.eventId, payload: payload ?? {} } : null);
    const described = describe(result.data, perNotifier);
    setMessage(kind === "resolved" && described.tone === "ok" ? { tone: "ok", text: `Resolved. ${described.text}` } : described);
  }

  if (!body) {
    return <div className="al-test">
      <button className={`outline-button${busy ? " spinning" : ""}`} disabled={busy} onClick={() => void send("firing")} type="button"><Icon name="refresh" size={15} />{busy ? "Sending…" : "Send test notification"}</button>
      {message ? <div className={message.tone === "ok" ? "restart-message text-green" : "detail-error"}><Icon name={message.tone === "ok" ? "check" : "alert"} size={15} />{message.text}</div> : null}
    </div>;
  }

  return <div className="al-test">
    <button aria-expanded={open} className="outline-button" onClick={() => setOpen(!open)} type="button"><Icon name="refresh" size={15} />Send test alert</button>
    {open ? <form className="al-test-form" onSubmit={(event) => { event.preventDefault(); void send("firing"); }}>
      <label className="al-field"><span>Alert</span><select onChange={(event) => { setAlert(event.target.value); setTarget(""); setFiring(null); }} value={alert}>
        <option value={GENERIC}>Generic test</option>
        {body.rules.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
        <option value={AI}>AI event</option>
      </select></label>
      {alert !== GENERIC ? <label className="al-field"><span>Target</span><select onChange={(event) => setTarget(event.target.value)} value={target}>
        <option value="">{alert === AI ? "Host" : "First target"}</option>
        {targets.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
      </select></label> : null}
      <label className="al-field"><span>Severity</span><select onChange={(event) => setSeverity(event.target.value)} value={severity}>
        <option value="">{alert === GENERIC || alert === AI ? "Default" : "Rule default"}</option>
        <option value="info">Info</option><option value="warning">Warning</option><option value="critical">Critical</option>
      </select></label>
      <div className="al-test-actions">
        <button className={`outline-button${busy ? " spinning" : ""}`} disabled={busy} type="submit">{busy ? "Sending…" : "Send test"}</button>
        {firing ? <button className="outline-button" disabled={busy} onClick={() => void send("resolved")} type="button">Send resolved</button> : null}
      </div>
    </form> : null}
    {message ? <div className={message.tone === "ok" ? "restart-message text-green" : "detail-error"}><Icon name={message.tone === "ok" ? "check" : "alert"} size={15} />{message.text}</div> : null}
  </div>;
}
