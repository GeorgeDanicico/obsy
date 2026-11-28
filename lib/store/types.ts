export type HostSample = {
  ts: number;
  cpu: number | null;
  memUsed: number | null;
  memTotal: number | null;
  diskUsed: number | null;
  diskTotal: number | null;
  /** bytes per second */
  netRx: number | null;
  /** bytes per second */
  netTx: number | null;
  load1: number | null;
};

export type ContainerSample = {
  ts: number;
  container: string;
  cpu: number | null;
  mem: number | null;
  memLimit: number | null;
  running: boolean;
  restarts: number | null;
};

export type CheckResultInput = {
  ts: number;
  serviceId: string;
  checkId: string;
  ok: boolean;
  latencyMs?: number | null;
  statusCode?: number | null;
  error?: string | null;
};

export type CheckResultRow = {
  ts: number;
  serviceId: string;
  checkId: string;
  ok: boolean;
  latencyMs: number | null;
  statusCode: number | null;
  error: string | null;
};

export type ServiceMetricsRow = {
  ts: number;
  serviceId: string;
  reqPerMin: number | null;
  errorRate: number | null;
  p95Ms: number | null;
  heartbeatAgeS: number | null;
};

export type HistoryRange = {
  from: number;
  to: number;
  /** Target number of buckets, default 120. */
  points?: number;
  /** Override "now" (tests). */
  now?: number;
};

/** One downsampled bucket; `ts` is the bucket start (ms). Other keys are averages, with `<key>Min`/`<key>Max` where useful. */
export type HistoryPoint = { ts: number } & Record<string, number | null>;

export type CheckHistoryPoint = {
  ts: number;
  count: number;
  okCount: number;
  avgLatencyMs: number | null;
  maxLatencyMs: number | null;
};

export type Uptime = { total: number; ok: number; percent: number | null };
export type UptimeDay = Uptime & { day: string };

export type AlertSeverity = "info" | "warning" | "critical";
export type AlertEventState = "firing" | "resolved";

export type AlertStateRow = {
  ruleId: string;
  target: string;
  state: string;
  since: number;
  value: number | null;
  lastNotifiedAt: number | null;
};

export type AlertEvent = {
  id: string;
  ruleId: string;
  target: string;
  severity: AlertSeverity | string;
  state: AlertEventState | string;
  value: number | null;
  threshold: number | null;
  message: string;
  source: string;
  startedAt: number;
  resolvedAt: number | null;
};

export type DbStats = {
  path: string;
  sizeBytes: number;
  rows: Record<string, number>;
};

export type MaintenanceResult = {
  rolledUpHours: number;
  deletedRaw: number;
  deletedHourly: number;
  deletedAlertEvents: number;
};

export type Store = {
  readonly path: string;
  close(): void;
  schemaVersion(): number;

  insertHostSample(s: HostSample): void;
  insertContainerSamples(rows: ContainerSample[]): void;
  insertCheckResult(r: CheckResultInput): void;
  insertServiceMetrics(rows: ServiceMetricsRow[]): void;

  runMaintenance(now?: number): MaintenanceResult;

  queryHostHistory(q: HistoryRange): HistoryPoint[];
  queryContainerHistory(q: HistoryRange & { container: string }): HistoryPoint[];
  queryServiceMetricsHistory(q: HistoryRange & { serviceId: string }): HistoryPoint[];
  queryCheckHistory(q: HistoryRange & { serviceId: string; checkId?: string }): CheckHistoryPoint[];

  queryUptime(q: { serviceId: string; checkId?: string; from: number; to: number }): Uptime;
  queryUptimeBars(q: { serviceId: string; days?: number; now?: number }): UptimeDay[];
  queryLatestCheckResults(serviceId: string): CheckResultRow[];
  /** The newest results of one check since `since`, newest first (at most `limit`). */
  queryRecentCheckOutcomes(q: { serviceId: string; checkId: string; since: number; limit: number }): { ts: number; ok: boolean }[];

  upsertAlertState(s: AlertStateRow): void;
  getAlertStates(): AlertStateRow[];
  deleteAlertState(ruleId: string, target: string): void;
  insertAlertEvent(e: AlertEvent): void;
  resolveAlertEvent(id: string, resolvedAt: number): void;
  listAlertEvents(q?: { limit?: number; serviceId?: string; state?: string; source?: string }): AlertEvent[];

  dbStats(): DbStats;
};
