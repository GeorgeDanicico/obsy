import type { InstanceState, Severity } from "@/lib/alerts";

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
