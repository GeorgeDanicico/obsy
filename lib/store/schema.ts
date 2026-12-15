export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

/** Mutable on purpose: tests may override. Read at call time. */
export const RETENTION = {
  rawMs: 7 * DAY_MS,
  hourlyMs: 90 * DAY_MS,
  alertEventsMs: 365 * DAY_MS,
};

export type Col = {
  /** SQL column name */
  sql: string;
  /** result key (camelCase) */
  key: string;
  /** "avg": output average (+min/max if minmax). "max": output only the max. */
  agg: "avg" | "max";
  minmax: boolean;
};

export type Desc = {
  raw: string;
  hourly: string;
  /** group keys besides the bucket (SQL names) */
  keys: string[];
  cols: Col[];
};

const avg = (sql: string, key: string, minmax = false): Col => ({ sql, key, agg: "avg", minmax });

export const HOST: Desc = {
  raw: "host_samples",
  hourly: "host_hourly",
  keys: [],
  cols: [
    avg("cpu", "cpu", true),
    avg("mem_used", "memUsed", true),
    avg("mem_total", "memTotal"),
    avg("disk_used", "diskUsed", true),
    avg("disk_total", "diskTotal"),
    avg("net_rx", "netRx", true),
    avg("net_tx", "netTx", true),
    avg("load1", "load1", true),
  ],
};

export const CONTAINER: Desc = {
  raw: "container_samples",
  hourly: "container_hourly",
  keys: ["container"],
  cols: [
    avg("cpu", "cpu", true),
    avg("mem", "mem", true),
    avg("mem_limit", "memLimit"),
    avg("running", "running"),
    { sql: "restarts", key: "restarts", agg: "max", minmax: false },
  ],
};

export const SERVICE_METRICS: Desc = {
  raw: "service_metrics",
  hourly: "service_metrics_hourly",
  keys: ["service_id"],
  cols: [
    avg("req_per_min", "reqPerMin", true),
    avg("error_rate", "errorRate", true),
    avg("p95_ms", "p95Ms", true),
    avg("heartbeat_age_s", "heartbeatAgeS", true),
  ],
};

export const DESCS = [HOST, CONTAINER, SERVICE_METRICS];

function hourlyDdl(d: Desc, pk: string[]): string {
  const cols = d.cols
    .map((c) => `${c.sql}_avg REAL, ${c.sql}_min REAL, ${c.sql}_max REAL, ${c.sql}_n INTEGER NOT NULL DEFAULT 0`)
    .join(", ");
  const keys = d.keys.map((k) => `${k} TEXT NOT NULL, `).join("");
  return `CREATE TABLE ${d.hourly} (bucket INTEGER NOT NULL, ${keys}n INTEGER NOT NULL, ${cols}, PRIMARY KEY (${pk.join(", ")})) WITHOUT ROWID;`;
}

/** Append-only list: index i migrates user_version i -> i+1. */
export const MIGRATIONS: string[] = [
  `
CREATE TABLE host_samples (
  ts INTEGER NOT NULL, cpu REAL, mem_used REAL, mem_total REAL, disk_used REAL, disk_total REAL,
  net_rx REAL, net_tx REAL, load1 REAL
);
CREATE INDEX idx_host_samples_ts ON host_samples(ts);

CREATE TABLE container_samples (
  ts INTEGER NOT NULL, container TEXT NOT NULL, cpu REAL, mem REAL, mem_limit REAL,
  running INTEGER, restarts INTEGER
);
CREATE INDEX idx_container_samples_ts ON container_samples(ts);
CREATE INDEX idx_container_samples_c_ts ON container_samples(container, ts);

CREATE TABLE check_results (
  ts INTEGER NOT NULL, service_id TEXT NOT NULL, check_id TEXT NOT NULL, ok INTEGER NOT NULL,
  latency_ms REAL, status_code INTEGER, error TEXT
);
CREATE INDEX idx_check_results_ts ON check_results(ts);
CREATE INDEX idx_check_results_s_c_ts ON check_results(service_id, check_id, ts);

CREATE TABLE service_metrics (
  ts INTEGER NOT NULL, service_id TEXT NOT NULL, req_per_min REAL, error_rate REAL, p95_ms REAL,
  heartbeat_age_s REAL
);
CREATE INDEX idx_service_metrics_ts ON service_metrics(ts);
CREATE INDEX idx_service_metrics_s_ts ON service_metrics(service_id, ts);

CREATE TABLE alert_events (
  id TEXT PRIMARY KEY, rule_id TEXT NOT NULL, target TEXT NOT NULL, severity TEXT NOT NULL,
  state TEXT NOT NULL, value REAL, threshold REAL, message TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '', started_at INTEGER NOT NULL, resolved_at INTEGER
);
CREATE INDEX idx_alert_events_started ON alert_events(started_at);
CREATE INDEX idx_alert_events_target ON alert_events(target);

CREATE TABLE alert_state (
  rule_id TEXT NOT NULL, target TEXT NOT NULL, state TEXT NOT NULL, since INTEGER NOT NULL,
  value REAL, last_notified_at INTEGER, PRIMARY KEY (rule_id, target)
);

${hourlyDdl(HOST, ["bucket"])}
${hourlyDdl(CONTAINER, ["bucket", "container"])}
${hourlyDdl(SERVICE_METRICS, ["bucket", "service_id"])}
CREATE INDEX idx_container_hourly_c ON container_hourly(container, bucket);
CREATE INDEX idx_service_metrics_hourly_s ON service_metrics_hourly(service_id, bucket);
CREATE TABLE check_hourly (
  bucket INTEGER NOT NULL, service_id TEXT NOT NULL, check_id TEXT NOT NULL,
  n INTEGER NOT NULL, ok_count INTEGER NOT NULL, lat_avg REAL, lat_max REAL, lat_n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket, service_id, check_id)
) WITHOUT ROWID;
CREATE INDEX idx_check_hourly_s ON check_hourly(service_id, bucket);
`,
  // 1: alert acknowledgements, test alerts, Telegram message links
  `
ALTER TABLE alert_events ADD COLUMN acked_at INTEGER;
ALTER TABLE alert_events ADD COLUMN acked_by TEXT;
ALTER TABLE alert_events ADD COLUMN ack_source TEXT;
ALTER TABLE alert_events ADD COLUMN test INTEGER NOT NULL DEFAULT 0;
ALTER TABLE alert_state ADD COLUMN acked_at INTEGER;
CREATE TABLE telegram_messages (
  chat_id TEXT NOT NULL, message_id INTEGER NOT NULL, event_id TEXT NOT NULL, sent_at INTEGER NOT NULL,
  PRIMARY KEY (chat_id, message_id, event_id)
) WITHOUT ROWID;
CREATE INDEX idx_telegram_messages_event ON telegram_messages(event_id);
`,
  // 2: the text of sent Telegram alert messages, so an ack can still rewrite them after a restart
  `
CREATE TABLE telegram_message_texts (
  chat_id TEXT NOT NULL, message_id INTEGER NOT NULL, html TEXT NOT NULL, keyboard TEXT NOT NULL, lines TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  PRIMARY KEY (chat_id, message_id)
) WITHOUT ROWID;
`,
];

export const ALL_TABLES = [
  "host_samples",
  "container_samples",
  "check_results",
  "service_metrics",
  "alert_events",
  "alert_state",
  "telegram_messages",
  "telegram_message_texts",
  "host_hourly",
  "container_hourly",
  "service_metrics_hourly",
  "check_hourly",
];
