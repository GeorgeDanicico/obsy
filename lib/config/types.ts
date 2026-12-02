// services.json v2: what Obsy monitors. See docs/plans/monitoring-v2.md, section 2.

export type ContainerRole = "web" | "worker" | "other";

export type ServiceContainer = {
  /** Docker container name, e.g. `expense-tracker-web`. */
  name: string;
  /** `worker` turns on heartbeat (`tick`) tracking. */
  role: ContainerRole;
};

type CheckBase = {
  /** Unique within its service. */
  id: string;
  /** How often the check runs, e.g. "60s" (default) or "5m". At least 10s. */
  interval?: string;
  /** How long one run may take, e.g. "5s" (default). Shorter than the interval. */
  timeout?: string;
};

export type HttpCheck = CheckBase & {
  type: "http";
  url: string;
  method?: "GET" | "HEAD";
  expect?: {
    /** Inclusive range of accepted status codes, e.g. [200, 299]. */
    status?: [number, number];
    maxResponseMs?: number;
    bodyContains?: string | null;
  };
};

export type TcpCheck = CheckBase & {
  type: "tcp";
  host: string;
  port: number;
};

export type Check = HttpCheck | TcpCheck;

export type Service = {
  id: string;
  name: string;
  accent?: string;
  port?: number;
  containers?: ServiceContainer[];
  checks?: Check[];
  logs?: { requestMetrics?: boolean };
  alerts?: { mute?: boolean };
};

export type ServicesConfig = {
  version: 2;
  services: Service[];
};

/** One monitored container with the service it belongs to. */
export type MonitoredContainer = {
  serviceId: string;
  serviceName: string;
  accent?: string;
  port?: number;
  container: string;
  role: ContainerRole;
};

export const DEFAULT_CHECK_INTERVAL = "60s";
export const DEFAULT_CHECK_TIMEOUT = "5s";
export const MIN_CHECK_INTERVAL_MS = 10_000;

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; errors: string[] };

const DURATION_UNITS: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 };
const DURATION_PATTERN = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/;

/**
 * Parses a duration such as "500ms", "60s", "5m" or "1h" into milliseconds.
 * Throws on anything else (no unit, negative, unknown unit, spaces, zero).
 */
export function parseDuration(value: string): number {
  const match = typeof value === "string" ? DURATION_PATTERN.exec(value) : null;
  if (!match) throw new Error(`invalid duration ${JSON.stringify(value)}: use a number and a unit (ms, s, m, h), e.g. "60s"`);
  const ms = Math.round(Number(match[1]) * DURATION_UNITS[match[2]]);
  if (!Number.isFinite(ms) || ms <= 0) throw new Error(`invalid duration ${JSON.stringify(value)}: must be greater than zero`);
  return ms;
}

/** Same as `parseDuration` but returns `undefined` instead of throwing. */
export function tryParseDuration(value: string): number | undefined {
  try {
    return parseDuration(value);
  } catch {
    return undefined;
  }
}

/** The effective interval of a check in milliseconds (default 60s). */
export function checkIntervalMs(check: Check): number {
  return parseDuration(check.interval ?? DEFAULT_CHECK_INTERVAL);
}

/** The effective timeout of a check in milliseconds (default 5s). */
export function checkTimeoutMs(check: Check): number {
  return parseDuration(check.timeout ?? DEFAULT_CHECK_TIMEOUT);
}
