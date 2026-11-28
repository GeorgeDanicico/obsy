// Types of the in-memory snapshot. `DashboardMetrics` is the `/api/metrics` response the current UI reads.

import type { ContainerRole, ServicesConfig } from "../config/types";

export type DockerHealthStatus = "healthy" | "unhealthy" | "starting" | "none" | "unknown";

/** One entry of `DashboardMetrics.apps`: a monitored container, identified by an app id (see `apps.ts`). */
export type MonitoredApp = {
  id: string;
  name: string;
  container: string;
  port?: number;
  accent?: string;
};

export type AppMetrics = MonitoredApp & {
  /** The service this container belongs to (services.json). */
  serviceId: string;
  role: ContainerRole;
  status: "live" | "degraded" | "offline" | "unknown";
  health: DockerHealthStatus;
  cpuPercent: number;
  memoryBytes: number;
  memoryLimitBytes: number;
  memoryPercent: number;
  networkRxBytes: number;
  networkTxBytes: number;
  blockReadBytes: number;
  blockWriteBytes: number;
  uptimeSeconds: number;
  restartCount: number;
  image: string;
  lastChecked: string;
  error?: string;
};

export type ProcessMetrics = {
  pid: number;
  name: string;
  command: string;
  cpuPercent: number;
  memoryBytes: number;
  memoryPercent: number;
};

export type SystemMetrics = {
  cpuPercent: number;
  cpuCores: number;
  loadAverage: number;
  memoryUsedBytes: number;
  memoryTotalBytes: number;
  memoryPercent: number;
  networkRxBytesPerSecond: number;
  networkTxBytesPerSecond: number;
  diskUsedBytes: number;
  diskTotalBytes: number;
  diskPercent: number;
};

export type DashboardMetrics = {
  generatedAt: string;
  hostname: string;
  dockerAvailable: boolean;
  restartEnabled: boolean;
  system: SystemMetrics;
  apps: AppMetrics[];
  processes: ProcessMetrics[];
};

/** Log-derived metrics of one service over the last 15 minutes (see `lib/logs/metrics`). */
export type ServiceLogMetrics = {
  serviceId: string;
  /** When the read finished (ms). */
  at: number;
  reqPerMin: number | null;
  /** 0 to 1. */
  errorRate: number | null;
  p95Ms: number | null;
  /** Age of the newest worker `tick`, seconds; null without a worker or without a tick in the window. */
  heartbeatAgeS: number | null;
  /** A worker container of this service has a stale (or missing) heartbeat. */
  heartbeatStale: boolean | null;
  /** Some container's log read failed or stopped early. */
  partial: boolean;
};

/** The latest result of one HTTP/TCP check (filled in by the checks job, T8). */
export type CheckResultFeedEntry = {
  serviceId: string;
  checkId: string;
  /** When the check finished (ms). */
  at: number;
  ok: boolean;
  latencyMs?: number | null;
  statusCode?: number | null;
  error?: string | null;
  /** Failed runs in a row, ending with this one (0 when it passed). */
  consecutiveFailures: number;
  /** Days until the https certificate expires; null/absent for http or tcp. */
  tlsDaysLeft?: number | null;
};

/** Latest check results keyed by `<serviceId>:<checkId>`. */
export type CheckResultFeed = ReadonlyMap<string, CheckResultFeedEntry>;

/** What `onCycle` listeners receive after every 15 s collection. */
export type CycleEvent = {
  snapshot: DashboardMetrics;
  /** The latest log metrics per service id (refreshed every 60 s, so up to a minute old). */
  serviceMetrics: ReadonlyMap<string, ServiceLogMetrics>;
  /** The services config the snapshot was collected with. */
  config: ServicesConfig;
  /** Latest HTTP/TCP check results, once the checks job exists (T8). Absent until then. */
  checks?: CheckResultFeed;
};
