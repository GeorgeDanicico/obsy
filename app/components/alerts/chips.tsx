import { useState } from "react";
import type { InstanceState, Severity } from "@/lib/alerts";
import { write } from "./api";

export function StateChip({ state, muted, disabled }: { state: InstanceState; muted?: boolean; disabled?: boolean }) {
  if (disabled) return <span className="al-chip al-off">off</span>;
  if (muted) return <span className="al-chip al-muted">muted</span>;
  const label = state === "ok" ? "OK" : state;
  return <span className={`al-chip al-${state}`}>{label}</span>;
}

export function SeverityChip({ severity }: { severity: Severity | string }) {
  return <span className={`al-sev al-sev-${severity}`}>{severity}</span>;
}

export function Toggle({ on, onChange, label, disabled }: { on: boolean; onChange: (next: boolean) => void; label: string; disabled?: boolean }) {
  return <button aria-checked={on} aria-label={label} className={on ? "al-switch on" : "al-switch"} disabled={disabled} onClick={() => onChange(!on)} role="switch" type="button"><span /></button>;
}

const ackTime = (ms: number) => new Date(ms).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

export function TestBadge() {
  return <span className="al-test-badge">Test</span>;
}

/** "Acked by X via Telegram · time" (the via part only where the source is known). */
export function AckChip({ ackedAt, ackedBy, ackSource, withTime }: { ackedAt: number; ackedBy: string | null; ackSource?: string | null; withTime?: boolean }) {
  const source = ackSource === "telegram" ? "Telegram" : ackSource === "web" ? "web" : null;
  const who = ackedBy && ackedBy.toLowerCase() !== source?.toLowerCase() ? ackedBy : null;
  const text = who ? `Acked by ${who}${source ? ` via ${source}` : ""}` : source ? `Acked via ${source}` : "Acked";
  return <span className="al-chip al-acked">{text}{withTime ? ` · ${ackTime(ackedAt)}` : ""}</span>;
}

/** Acknowledges an event through the API; the server also updates the Telegram message. */
export function AckButton({ eventId, label, onDone }: { eventId: string; label: string; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function ack() {
    setBusy(true);
    setError(null);
    const result = await write(`/api/alerts/events/${encodeURIComponent(eventId)}/ack`, "POST", "alerts-ack");
    setBusy(false);
    if (!result.ok) setError(result.error);
    onDone();
  }
  return <span className="al-ack">
    <button aria-label={label} className="outline-button" disabled={busy} onClick={() => void ack()} type="button">{busy ? "Acknowledging…" : "Acknowledge"}</button>
    {error ? <small className="al-ack-error" role="alert">{error}</small> : null}
  </span>;
}
