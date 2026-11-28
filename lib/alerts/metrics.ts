// The fixed catalogue of metrics alert rules can watch, and how each is read from a collector cycle.
// A reader returns `undefined` for missing data ("unknown"), which never changes an alert's state.

import type { Check, ServicesConfig } from "../config/types";
import type { AppMetrics, CheckResultFeed, CycleEvent, ServiceLogMetrics } from "../collector/snapshot";
import { METRICS_WINDOW_MS } from "../logs/metrics";
import type { Comparison } from "./types";

export type MetricScope = "host" | "service" | "container" | "check";

export const METRIC_IDS = [
  "host.cpu.percent",
  "host.memory.percent",
  "host.disk.percent",
  "host.load1",
  "docker.available",
  "container.running",
  "container.memory.percent_of_limit",
  "container.cpu.percent",
  "container.restarts_10m",
  "check.ok",
  "check.consecutive_failures",
  "check.latency_ms",
  "check.tls_days_left",
  "service.error_rate",
  "service.p95_ms",
  "service.heartbeat_age_s",
] as const;

export type MetricId = (typeof METRIC_IDS)[number];

export type MetricDefinition = {
  id: MetricId;
  label: string;
  /** Shown after the value: "%", "ms", "s", "days", "" (a count or a 0/1 flag). */
  unit: string;
  scope: MetricScope;
  /** 0/1 flags (running, ok, available): the UI offers "is 0" instead of a number. */
  boolean?: boolean;
  /** What a new rule on this metric starts with in the UI. */
  defaultComparison: Comparison;
  defaultThreshold: number;
  /**
   * Hysteresis: a firing alert only counts as "false" once the value is past the threshold by this much
   * (e.g. an `above 90 %` alert resolves below 88 %), so values hovering at the threshold don't flap.
   */
  resolveMargin?: number;
  /** The largest meaningful threshold (100 for shares in %, 1 for 0/1 flags); thresholds are never negative. */
  max?: number;
  /** The data comes from Docker (stats, inspect or container logs): unknown while Docker is unreachable. */
  needsDocker: boolean;
  description: string;
};

export const METRICS: readonly MetricDefinition[] = [
  { id: "host.cpu.percent", max: 100, label: "Host CPU", unit: "%", scope: "host", defaultComparison: "above", defaultThreshold: 90, resolveMargin: 2, needsDocker: false, description: "CPU use of the whole host, 0–100 %." },
  { id: "host.memory.percent", max: 100, label: "Host RAM", unit: "%", scope: "host", defaultComparison: "above", defaultThreshold: 90, resolveMargin: 2, needsDocker: false, description: "Memory in use on the host." },
  { id: "host.disk.percent", max: 100, label: "Host disk", unit: "%", scope: "host", defaultComparison: "above", defaultThreshold: 85, resolveMargin: 1, needsDocker: false, description: "Disk space in use on the root file system." },
  { id: "host.load1", label: "Host load (1 min)", unit: "", scope: "host", defaultComparison: "above", defaultThreshold: 4, resolveMargin: 0.2, needsDocker: false, description: "1-minute load average." },
  { id: "docker.available", max: 1, label: "Docker reachable", unit: "", scope: "host", boolean: true, defaultComparison: "below", defaultThreshold: 1, needsDocker: false, description: "1 while Obsy can talk to Docker, 0 otherwise." },
  { id: "container.running", max: 1, label: "Container running", unit: "", scope: "container", boolean: true, defaultComparison: "below", defaultThreshold: 1, needsDocker: true, description: "1 while the container runs, 0 when it is stopped or missing." },
  { id: "container.memory.percent_of_limit", max: 100, label: "Container memory (of limit)", unit: "%", scope: "container", defaultComparison: "above", defaultThreshold: 90, resolveMargin: 2, needsDocker: true, description: "Memory use as a share of the container's memory limit (unknown without a limit)." },
  { id: "container.cpu.percent", label: "Container CPU", unit: "%", scope: "container", defaultComparison: "above", defaultThreshold: 90, resolveMargin: 2, needsDocker: true, description: "CPU use of the container (100 % = one core)." },
  { id: "container.restarts_10m", label: "Restarts in 10 min", unit: "", scope: "container", defaultComparison: "above", defaultThreshold: 2, needsDocker: true, description: "How often the container restarted in the last 10 minutes." },
  { id: "check.ok", max: 1, label: "Check passing", unit: "", scope: "check", boolean: true, defaultComparison: "below", defaultThreshold: 1, needsDocker: false, description: "1 when the latest run of the check passed, 0 when it failed." },
  { id: "check.consecutive_failures", label: "Check failures in a row", unit: "", scope: "check", defaultComparison: "above", defaultThreshold: 1, needsDocker: false, description: "Failed runs of the check in a row." },
  { id: "check.latency_ms", label: "Response time", unit: "ms", scope: "check", defaultComparison: "above", defaultThreshold: 2000, resolveMargin: 100, needsDocker: false, description: "Response time of the latest run of the check." },
  { id: "check.tls_days_left", label: "TLS certificate days left", unit: "days", scope: "check", defaultComparison: "below", defaultThreshold: 14, needsDocker: false, description: "Days until the https certificate expires." },
  { id: "service.error_rate", max: 100, label: "Error rate (5xx)", unit: "%", scope: "service", defaultComparison: "above", defaultThreshold: 5, resolveMargin: 1, needsDocker: true, description: "Share of requests answered with 5xx over the last 15 minutes (needs at least 20 requests)." },
  { id: "service.p95_ms", label: "p95 response time", unit: "ms", scope: "service", defaultComparison: "above", defaultThreshold: 1000, resolveMargin: 50, needsDocker: true, description: "95th percentile request duration from the logs, last 15 minutes." },
  { id: "service.heartbeat_age_s", label: "Heartbeat age", unit: "s", scope: "service", defaultComparison: "above", defaultThreshold: 90, needsDocker: true, description: "Seconds since the worker's last `tick` log line." },
];

export const METRICS_BY_ID: ReadonlyMap<MetricId, MetricDefinition> = new Map(METRICS.map((metric) => [metric.id, metric]));

export function metricDefinition(id: MetricId): MetricDefinition {
  const metric = METRICS_BY_ID.get(id);
  if (!metric) throw new Error(`unknown metric ${id}`);
  return metric;
}

export const isMetricId = (value: unknown): value is MetricId => typeof value === "string" && METRICS_BY_ID.has(value as MetricId);

/** service.error_rate needs at least this many requests in the window; below it the condition is false. */
export const ERROR_RATE_MIN_REQUESTS = 20;
export const RESTART_WINDOW_MS = 10 * 60_000;
/** Log metrics older than this (the log job stopped) count as missing. */
export const SERVICE_METRICS_MAX_AGE_MS = 5 * 60_000;
/** Check results older than this count as missing. */
export const CHECK_RESULT_MAX_AGE_MS = 10 * 60_000;
const MAX_RESTART_SAMPLES = 64;

/** What a rule instance watches. */
export type TargetRef =
  | { kind: "host" }
  | { kind: "service"; serviceId: string }
  | { kind: "container"; serviceId: string; container: string }
  | { kind: "check"; serviceId: string; checkId: string; check: Check };

/** A reading: the value, plus whether the condition may hold at all (error rate with too few requests: no). */
export type Reading = { value: number; eligible: boolean };

/**
 * Per-container restart counts of the last 10 minutes (bounded: at most 64 samples per container,
 * containers not seen in a Docker reading are forgotten).
 */
export class RestartHistory {
  private readonly samples = new Map<string, { ts: number; count: number }[]>();

  record(container: string, ts: number, count: number) {
    let list = this.samples.get(container);
    if (!list) this.samples.set(container, (list = []));
    list.push({ ts, count });
    const cutoff = ts - RESTART_WINDOW_MS;
    while (list.length && (list[0].ts < cutoff || list.length > MAX_RESTART_SAMPLES)) list.shift();
  }

  /** Keeps only these containers. */
  retain(containers: ReadonlySet<string>) {
    for (const name of this.samples.keys()) if (!containers.has(name)) this.samples.delete(name);
  }

  /** Restarts within the window: the sum of increases between samples (a recreated container resets its count). */
  restartsWithin(container: string, now: number, windowMs = RESTART_WINDOW_MS): number | undefined {
    const list = this.samples.get(container);
    if (!list?.length) return undefined;
    const cutoff = now - windowMs;
    let total = 0;
    let previous: number | null = null;
    for (const sample of list) {
      if (sample.ts < cutoff) continue;
      if (previous !== null && sample.count > previous) total += sample.count - previous;
      previous = sample.count;
    }
    return previous === null ? undefined : total;
  }

  get size() {
    return this.samples.size;
  }
}

/**
 * Until the checks job (T8) feeds results, the service's first http check is still probed by the collector
 * for the main container's "live" status. This keeps a failure streak from that, so "Service down" works.
 */
export class FallbackCheckStreaks {
  private readonly streaks = new Map<string, number>();

  update(key: string, ok: boolean | undefined) {
    if (ok === undefined) return;
    this.streaks.set(key, ok ? 0 : (this.streaks.get(key) ?? 0) + 1);
  }

  get(key: string) {
    return this.streaks.get(key);
  }

  retain(keys: ReadonlySet<string>) {
    for (const key of this.streaks.keys()) if (!keys.has(key)) this.streaks.delete(key);
  }
}

/** Everything a cycle offers, indexed once, plus the history the engine keeps between cycles. */
export type MetricInput = {
  now: number;
  event: CycleEvent;
  dockerAvailable: boolean;
  appsByContainer: ReadonlyMap<string, AppMetrics>;
  serviceMetrics: ReadonlyMap<string, ServiceLogMetrics>;
  checks: CheckResultFeed | undefined;
  /** Fallback check results (`<serviceId>:<checkId>` → ok), only when `checks` is absent. */
  fallbackChecks: ReadonlyMap<string, boolean>;
  fallbackStreaks: FallbackCheckStreaks;
  restarts: RestartHistory;
};

export const checkKey = (serviceId: string, checkId: string) => `${serviceId}:${checkId}`;

/** The main container's health-check result as a check result, when the collector probed it. */
function fallbackCheckResults(config: ServicesConfig, appsByContainer: ReadonlyMap<string, AppMetrics>, dockerAvailable: boolean): Map<string, boolean> {
  const results = new Map<string, boolean>();
  if (!dockerAvailable) return results;
  for (const service of config.services) {
    const check = service.checks?.find((candidate) => candidate.type === "http");
    if (!check || !service.containers?.length) continue;
    // The collector probes on the main container (the first web one, else the first) while it runs.
    const primary = service.containers.find((container) => container.role === "web") ?? service.containers[0];
    const app = appsByContainer.get(primary.name);
    if (!app || (app.status !== "live" && app.status !== "degraded")) continue;
    results.set(checkKey(service.id, check.id), app.status === "live");
  }
  return results;
}

/**
 * Builds the input of one evaluation and advances the history (restart samples, fallback check streaks).
 * Call exactly once per cycle.
 */
export function observeCycle(event: CycleEvent, now: number, restarts: RestartHistory, fallbackStreaks: FallbackCheckStreaks): MetricInput {
  const { snapshot } = event;
  const dockerAvailable = snapshot.dockerAvailable;
  const appsByContainer = new Map(snapshot.apps.map((app) => [app.container, app]));
  if (dockerAvailable) {
    for (const app of snapshot.apps) if (app.status !== "unknown") restarts.record(app.container, now, app.restartCount);
    restarts.retain(new Set(snapshot.apps.map((app) => app.container)));
  }
  const fallbackChecks = event.checks ? new Map<string, boolean>() : fallbackCheckResults(event.config, appsByContainer, dockerAvailable);
  for (const [key, ok] of fallbackChecks) fallbackStreaks.update(key, ok);
  if (!event.checks && dockerAvailable) {
    const keys = new Set<string>();
    for (const service of event.config.services) for (const check of service.checks ?? []) keys.add(checkKey(service.id, check.id));
    fallbackStreaks.retain(keys);
  }
  return { now, event, dockerAvailable, appsByContainer, serviceMetrics: event.serviceMetrics, checks: event.checks, fallbackChecks, fallbackStreaks, restarts };
}

const finite = (value: number | null | undefined): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const percentOf = (used: number, total: number) => (total > 0 ? (used / total) * 100 : undefined);
const plain = (value: number | undefined): Reading | undefined => (value === undefined ? undefined : { value, eligible: true });

function freshServiceMetrics(input: MetricInput, serviceId: string): ServiceLogMetrics | undefined {
  const metrics = input.serviceMetrics.get(serviceId);
  if (!metrics || input.now - metrics.at > SERVICE_METRICS_MAX_AGE_MS) return undefined;
  return metrics;
}

function checkResult(input: MetricInput, serviceId: string, checkId: string) {
  const entry = input.checks?.get(checkKey(serviceId, checkId));
  if (!entry || input.now - entry.at > CHECK_RESULT_MAX_AGE_MS) return undefined;
  return entry;
}

/** The current value of a metric for a target; `undefined` when unknown. */
export function readMetric(metric: MetricId, target: TargetRef, input: MetricInput): Reading | undefined {
  const system = input.event.snapshot.system;
  switch (metric) {
    case "host.cpu.percent":
      return plain(finite(system.cpuPercent));
    case "host.memory.percent":
      return plain(system.memoryTotalBytes > 0 ? finite(system.memoryPercent) : undefined);
    case "host.disk.percent":
      return plain(system.diskTotalBytes > 0 ? finite(percentOf(system.diskUsedBytes, system.diskTotalBytes)) : undefined);
    case "host.load1":
      return plain(finite(system.loadAverage));
    case "docker.available":
      return plain(input.dockerAvailable ? 1 : 0);
  }

  if (target.kind === "container") {
    if (!input.dockerAvailable) return undefined;
    const app = input.appsByContainer.get(target.container);
    switch (metric) {
      case "container.running":
        // Docker answered: a missing container ("unknown") is as down as a stopped one.
        if (!app) return undefined;
        return plain(app.status === "live" || app.status === "degraded" ? 1 : 0);
      case "container.memory.percent_of_limit": {
        if (!app || app.status === "offline" || app.status === "unknown") return undefined;
        // Without a limit, docker stats reports the host's memory as the limit.
        const limit = app.memoryLimitBytes;
        const hostTotal = system.memoryTotalBytes;
        if (!(limit > 0) || (hostTotal > 0 && limit >= hostTotal * 0.98)) return undefined;
        return plain(finite(percentOf(app.memoryBytes, limit)));
      }
      case "container.cpu.percent":
        if (!app || app.status === "offline" || app.status === "unknown") return undefined;
        return plain(finite(app.cpuPercent));
      case "container.restarts_10m":
        return plain(input.restarts.restartsWithin(target.container, input.now));
      case "service.heartbeat_age_s":
        return readServiceMetric(metric, target.serviceId, input);
    }
    return undefined;
  }

  if (target.kind === "service") return readServiceMetric(metric, target.serviceId, input);

  if (target.kind === "check") {
    const key = checkKey(target.serviceId, target.checkId);
    if (input.checks) {
      const entry = checkResult(input, target.serviceId, target.checkId);
      if (!entry) return undefined;
      switch (metric) {
        case "check.ok":
          return plain(entry.ok ? 1 : 0);
        case "check.consecutive_failures":
          return plain(finite(entry.consecutiveFailures));
        case "check.latency_ms":
          // A failed run's latency is usually the timeout: "Service down" covers it, not "slow".
          return plain(entry.ok ? finite(entry.latencyMs) : undefined);
        case "check.tls_days_left":
          return plain(finite(entry.tlsDaysLeft));
      }
      return undefined;
    }
    switch (metric) {
      case "check.ok": {
        const ok = input.fallbackChecks.get(key);
        return plain(ok === undefined ? undefined : ok ? 1 : 0);
      }
      case "check.consecutive_failures":
        return input.fallbackChecks.has(key) ? plain(input.fallbackStreaks.get(key)) : undefined;
    }
    return undefined;
  }
  return undefined;
}

function readServiceMetric(metric: MetricId, serviceId: string, input: MetricInput): Reading | undefined {
  if (!input.dockerAvailable) return undefined;
  const metrics = freshServiceMetrics(input, serviceId);
  if (!metrics) return undefined;
  switch (metric) {
    case "service.error_rate": {
      const rate = finite(metrics.errorRate);
      if (rate === undefined || metrics.reqPerMin === null) return undefined;
      const requests = metrics.reqPerMin * (METRICS_WINDOW_MS / 60_000);
      return { value: rate * 100, eligible: requests >= ERROR_RATE_MIN_REQUESTS };
    }
    case "service.p95_ms":
      return plain(finite(metrics.p95Ms));
    case "service.heartbeat_age_s": {
      const age = finite(metrics.heartbeatAgeS);
      // The age was measured when the logs were read (up to a minute ago); add the time since.
      if (age !== undefined) return plain(Math.round(age + Math.max(0, input.now - metrics.at) / 1000));
      // A worker with no tick at all in the 15-minute window: at least that old.
      if (metrics.heartbeatStale === true) return plain(METRICS_WINDOW_MS / 1000);
      return undefined;
    }
  }
  return undefined;
}
