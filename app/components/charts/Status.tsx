import { formatUptime, uptimeTone } from "./helpers";

export type DotStatus = "up" | "degraded" | "down" | "unknown";
const LABEL: Record<DotStatus, string> = { up: "Up", degraded: "Degraded", down: "Down", unknown: "Unknown" };

export function StatusDot({ status, size = 9, pulse = false, label }: { status: DotStatus; size?: number; pulse?: boolean; label?: string }) {
  return <span aria-label={label ?? LABEL[status]} className={`ch-dot-status ch-dot-${status}${pulse && status !== "unknown" ? " is-pulse" : ""}`} role="img" style={{ height: size, width: size }} title={label ?? LABEL[status]} />;
}

export function UptimeBadge({ percent }: { percent: number | null }) {
  return <span className={`ch-badge ch-tone-text-${uptimeTone(percent)}`}>{formatUptime(percent)}</span>;
}
