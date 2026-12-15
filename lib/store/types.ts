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
  /** When the current firing incident was acknowledged (suppresses reminders). */
  ackedAt: number | null;
};

/** Input for upsertAlertState; `ackedAt` omitted = keep the stored ack while the same incident continues. */
export type AlertStateInput = Omit<AlertStateRow, "ackedAt"> & { ackedAt?: number | null };

export type AckSource = "telegram" | "web";

/** A sent Telegram alert message: its HTML, inline keyboard, and each alert's line by event id. */
export type TelegramMessageText = {
  html: string;
  keyboard: { text: string; callback_data: string }[][];
  lines: Record<string, string>;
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
  ackedAt: number | null;
  ackedBy: string | null;
  ackSource: string | null;
  test: boolean;
};

/** Input for insertAlertEvent; ack and test fields default to null / false. */
export type AlertEventInput = Omit<AlertEvent, "ackedAt" | "ackedBy" | "ackSource" | "test"> &
  Partial<Pick<AlertEvent, "ackedAt" | "ackedBy" | "ackSource" | "test">>;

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
  deletedTelegramMessages: number;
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

  upsertAlertState(s: AlertStateInput): void;
  getAlertStates(): AlertStateRow[];
  deleteAlertState(ruleId: string, target: string): void;
  insertAlertEvent(e: AlertEventInput): void;
  resolveAlertEvent(id: string, resolvedAt: number): void;
  /** `test`: undefined = all, false = only real alerts, true = only test alerts. */
  listAlertEvents(q?: { limit?: number; serviceId?: string; state?: string; source?: string; test?: boolean }): AlertEvent[];
  getAlertEvent(id: string): AlertEvent | null;
  /** First ack wins; `changed` is false when the event was already acked. Null when the id doesn't exist. */
  ackAlertEvent(id: string, ack: { at: number; by: string; source: AckSource }): { event: AlertEvent; changed: boolean } | null;
  linkTelegramMessage(l: { chatId: string; messageId: number; eventIds: string[]; sentAt: number }): void;
  telegramMessagesForEvent(eventId: string): { chatId: string; messageId: number }[];
  eventsForTelegramMessage(chatId: string, messageId: number): string[];
  /** Saves or replaces a sent message's text (`sent_at` keeps the first value); pruned with `telegram_messages`. */
  saveTelegramMessageText(m: TelegramMessageText & { chatId: string; messageId: number; sentAt: number }): void;
  /** Null when not saved or unreadable. */
  telegramMessageText(chatId: string, messageId: number): TelegramMessageText | null;

  dbStats(): DbStats;
};
