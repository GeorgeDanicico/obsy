// Response shapes of /api/status and /api/history.

import type { ContainerRole } from "../config/types";

export type OverallStatus = "operational" | "degraded" | "down" | "unknown";
export type ServiceStatus = "up" | "degraded" | "down" | "unknown";

export type HostPoint = { ts: number; cpu: number | null; memory: number | null; disk: number | null; network: number | null };

export type HostStatus = {
  cpuPercent: number;
  cpuCores: number;
  loadAverage: number;
  memoryPercent: number;
  memoryUsedBytes: number;
  memoryTotalBytes: number;
  diskPercent: number;
  diskUsedBytes: number;
  diskTotalBytes: number;
  networkRxBytesPerSecond: number;
  networkTxBytesPerSecond: number;
  /** 24 h, about 96 points (memory and disk are percentages, network is rx+tx bytes per second). */
  history: { from: number; to: number; points: HostPoint[] };
};

export type ContainerStatus = {
  id: string;
  container: string;
  role: ContainerRole;
  status: ServiceStatus;
  cpu: number | null;
  memory: number | null;
  memoryLimit: number | null;
  restarts: number | null;
  uptime: number | null;
};

export type CheckStatus = {
  id: string;
  ok: boolean;
  status: ServiceStatus;
  ts: number;
  latencyMs: number | null;
  statusCode: number | null;
  error: string | null;
};

export type UptimeSummary = { h24: number | null; d7: number | null; d30: number | null };
/** One UTC day. `total`/`ok` count check results; both 0 when the day's percent comes from container samples (or there is no data). */
export type UptimeBar = { day: string; percent: number | null; total: number; ok: number };

export type ServiceLogSummary = {
  reqPerMin: number | null;
  errorRate: number | null;
  p95: number | null;
  heartbeatAgeS: number | null;
  heartbeatStale: boolean | null;
  at: number;
};

export type ServiceReport = {
  id: string;
  name: string;
  accent: string | null;
  status: ServiceStatus;
  containers: ContainerStatus[];
  checks: CheckStatus[];
  uptime: UptimeSummary;
  /** "checks" when measured by check results, "containers" when derived from container samples, null without data. */
  uptimeSource: "checks" | "containers" | null;
  uptimeBars: UptimeBar[];
  responseTime24h: { ts: number; avgLatencyMs: number | null }[];
  logMetrics: ServiceLogSummary | null;
};

export type IncidentSummary = {
  id: string;
  ruleId: string;
  target: string;
  severity: string;
  state: string;
  message: string;
  /** "ai" for events raised through POST /api/alerts/events; the stored message is then "title\nmessage". */
  source: string;
  startedAt: number;
  resolvedAt: number | null;
};

export type CollectorSummary = {
  started: boolean;
  startedAt: string | null;
  lastSnapshotAt: string | null;
  lastHistoryWriteAt: string | null;
  lastLogMetricsAt: string | null;
  lastMaintenanceAt: string | null;
  jobs: Record<string, { runs: number; failures: number; lastSuccessAt: string | null; error: string | null }>;
  store: { open: boolean; error: string | null };
  config: { loadedAt: string | null; error: string | null; ensureError: string | null };
};

export type StatusResponse = {
  generatedAt: string;
  hostname: string;
  dockerAvailable: boolean;
  overall: OverallStatus;
  counts: { services: number; up: number; degraded: number; down: number; unknown: number };
  host: HostStatus;
  services: ServiceReport[];
  incidents: IncidentSummary[];
  collector: CollectorSummary;
};

export type HistoryScope = "host" | "container" | "service" | "check";

export const HISTORY_RANGES = ["1h", "24h", "7d", "30d"] as const;
export type HistoryRangeName = (typeof HISTORY_RANGES)[number];
