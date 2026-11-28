// Pure derivations: status mapping, overall status, uptime percentages.

import type { AppMetrics } from "../collector/snapshot";
import type { HistoryPoint } from "../store/types";
import type { OverallStatus, ServiceStatus } from "./types";

const SEVERITY: Record<ServiceStatus, number> = { up: 0, unknown: 1, degraded: 2, down: 3 };

export function containerStatus(status: AppMetrics["status"] | undefined): ServiceStatus {
  switch (status) {
    case "live":
      return "up";
    case "degraded":
      return "degraded";
    case "offline":
      return "down";
    default:
      return "unknown";
  }
}

/** The worst of the given statuses (down > degraded > unknown > up); "unknown" for an empty list. */
export function worstStatus(statuses: readonly ServiceStatus[]): ServiceStatus {
  if (!statuses.length) return "unknown";
  return statuses.reduce((worst, s) => (SEVERITY[s] > SEVERITY[worst] ? s : worst));
}

/** Overall page status: the worst service; "unknown" with no services or when nothing is known at all. */
export function overallStatus(services: readonly ServiceStatus[]): OverallStatus {
  if (!services.length || services.every((s) => s === "unknown")) return "unknown";
  const worst = worstStatus(services);
  return worst === "up" ? "operational" : worst;
}

/** Mean of a bucketed 0..1 `running` series as a percentage; null when no bucket has data. */
export function runningPercent(points: readonly HistoryPoint[]): number | null {
  const values = points.map((p) => p.running).filter((v): v is number => typeof v === "number");
  if (!values.length) return null;
  return (values.reduce((a, b) => a + b, 0) / values.length) * 100;
}

/** A service is only as available as its least available container. */
export function minPercent(values: readonly (number | null)[]): number | null {
  const known = values.filter((v): v is number => v !== null);
  return known.length ? Math.min(...known) : null;
}
