// The background collector: one per process. Gathers host and container metrics every 15 s into an
// in-memory snapshot, writes 1-minute history and log metrics to SQLite, and runs retention hourly.

import os from "node:os";
import path from "node:path";

import { configDir } from "../config/dir";
import { ensureServicesConfig, getServicesConfig, getServicesConfigStatus } from "../config/services";
import type { ConfigFileStatus } from "../config/file-store";
import type { ServicesConfig } from "../config/types";
import type { AppLogMetrics } from "../logs/metrics";
import { getLogService } from "../logs/service";
import { getStore } from "../store/store";
import type { ServiceMetricsRow, Store } from "../store/types";
import { mapServicesToApps, type AppEntry } from "./apps";
import { collectContainers } from "./containers";
import { defaultDockerRunner, type DockerRunner } from "./docker";
import { createHostSampler, type HostSampler } from "./host";
import { MinuteAggregator } from "./minute";
import { createCheckRunner, type CheckRunner } from "./checks";
import { isRestartEnabled } from "./restart";
import { createScheduler, type JobStatus, type Timers } from "./scheduler";
import type { CycleEvent, DashboardMetrics, ServiceLogMetrics } from "./snapshot";

export const INTERVALS = {
  snapshot: 15_000,
  history: 60_000,
  logMetrics: 60_000,
  maintenance: 60 * 60_000,
  /** How long after the last `/api/metrics` request the UI counts as open (processes are collected). */
  uiActive: 60_000,
  /** How often opening obsy.db is retried after a failure. */
  storeRetry: 5 * 60_000,
};

export type Intervals = typeof INTERVALS;

export type CollectorDeps = {
  now?: () => number;
  timers?: Timers;
  runDocker?: DockerRunner;
  /** The HTTP/TCP checks job (default: a runner writing to obsy.db). */
  checks?: CheckRunner;
  host?: HostSampler;
  getConfig?: () => Promise<ServicesConfig>;
  ensureConfig?: () => Promise<unknown>;
  configStatus?: () => ConfigFileStatus;
  openStore?: () => Store;
  /** Log metrics of the given app ids (default: the shared `lib/logs` service, with its cache and limits). */
  readLogMetrics?: (ids: string[]) => Promise<AppLogMetrics[]>;
  hostname?: string;
  restartEnabled?: () => boolean;
  log?: (message: string) => void;
  intervals?: Partial<Intervals>;
};

export type CycleListener = (event: CycleEvent) => void | Promise<void>;

export type StoreStatus = { open: boolean; path: string | null; error: string | null; lastAttemptAt: string | null };

export type CollectorStatus = {
  started: boolean;
  startedAt: string | null;
  uiActive: boolean;
  lastSnapshotAt: string | null;
  lastHistoryWriteAt: string | null;
  lastLogMetricsAt: string | null;
  lastMaintenanceAt: string | null;
  pendingMinutes: number;
  jobs: Record<string, JobStatus>;
  store: StoreStatus;
  config: ConfigFileStatus & { ensureError: string | null };
};

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 500);

const defaultReadLogMetrics = (ids: string[]): Promise<AppLogMetrics[]> => getLogService().collectMetrics(ids);

/** Folds the per-container log metrics of each service into one row per service. */
export function summarizeServiceMetrics(config: ServicesConfig, apps: readonly AppEntry[], results: readonly AppLogMetrics[], at: number): Map<string, ServiceLogMetrics> {
  const byId = new Map(results.map((result) => [result.id, result]));
  const summaries = new Map<string, ServiceLogMetrics>();
  for (const service of config.services) {
    const own = apps.filter((app) => app.serviceId === service.id);
    const mine = own.flatMap((app) => (byId.has(app.id) ? [byId.get(app.id)!] : []));
    if (!mine.length) continue;

    let requests = 0;
    let errors = 0;
    let perMinute: number | null = null;
    let p95: number | null = null;
    let heartbeatAge: number | null = null;
    let heartbeatStale: boolean | null = null;
    let partial = false;
    for (const result of mine) {
      if (!result.ok) {
        partial = true;
        continue;
      }
      partial ||= result.partial;
      if (result.requests && service.logs?.requestMetrics !== false) {
        requests += result.requests.requests;
        errors += result.requests.errors;
        perMinute = (perMinute ?? 0) + result.requests.perMinute;
        if (result.requests.p95 !== null) p95 = Math.max(p95 ?? 0, result.requests.p95);
      }
      if (result.heartbeat) {
        heartbeatStale = (heartbeatStale ?? false) || result.heartbeat.stale;
        if (result.heartbeat.ageSeconds !== null) heartbeatAge = Math.max(heartbeatAge ?? 0, result.heartbeat.ageSeconds);
      }
    }
    summaries.set(service.id, {
      serviceId: service.id,
      at,
      reqPerMin: perMinute,
      errorRate: perMinute === null ? null : requests ? errors / requests : 0,
      p95Ms: p95,
      heartbeatAgeS: heartbeatAge,
      heartbeatStale,
      partial,
    });
  }
  return summaries;
}

export function createCollector(deps: CollectorDeps = {}) {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((message: string) => console.error(`[obsy] ${message}`));
  const intervals: Intervals = { ...INTERVALS, ...deps.intervals };
  const runDocker = deps.runDocker ?? defaultDockerRunner;
  const host = deps.host ?? createHostSampler({ now });
  const getConfig = deps.getConfig ?? getServicesConfig;
  const ensureConfig = deps.ensureConfig ?? ensureServicesConfig;
  const configStatus = deps.configStatus ?? getServicesConfigStatus;
  const openStore = deps.openStore ?? (() => getStore(path.join(configDir(), "obsy.db")));
  const readLogMetrics = deps.readLogMetrics ?? defaultReadLogMetrics;
  const hostname = deps.hostname ?? process.env.OBSY_HOSTNAME ?? os.hostname();
  const restartEnabled = deps.restartEnabled ?? isRestartEnabled;

  const scheduler = createScheduler({ now, timers: deps.timers, log });
  const minutes = new MinuteAggregator();
  const checks = deps.checks ?? createCheckRunner({ now, log, getStore: () => ensureStore() });
  const listeners = new Set<CycleListener>();

  let latest: DashboardMetrics | undefined;
  let serviceMetrics: ReadonlyMap<string, ServiceLogMetrics> = new Map();
  let startedAt: number | null = null;
  let lastRequestAt: number | null = null;
  let lastSnapshotAt: number | null = null;
  let lastHistoryWriteAt: number | null = null;
  let lastLogMetricsAt: number | null = null;
  let lastMaintenanceAt: number | null = null;
  let configEnsured = false;
  let ensureError: string | null = null;
  let store: Store | null = null;
  let storeError: string | null = null;
  let storeAttemptAt: number | null = null;
  let listenerErrorLoggedAt: number | null = null;

  const uiActive = () => lastRequestAt !== null && now() - lastRequestAt <= intervals.uiActive;

  /** The store, opening it if needed; null while it can't be opened (retried every 5 minutes). */
  function ensureStore(): Store | null {
    if (store) return store;
    if (storeAttemptAt !== null && now() - storeAttemptAt < intervals.storeRetry) return null;
    storeAttemptAt = now();
    try {
      store = openStore();
      if (storeError) log(`obsy.db opened at ${store.path}`);
      storeError = null;
    } catch (error) {
      storeError = messageOf(error);
      log(`could not open obsy.db (history is not recorded; retrying in ${Math.round(intervals.storeRetry / 60_000)} min): ${storeError}`);
    }
    return store;
  }

  async function loadConfig(): Promise<ServicesConfig> {
    if (!configEnsured) {
      try {
        await ensureConfig();
        configEnsured = true;
        ensureError = null;
      } catch (error) {
        // Keep going with whatever getConfig serves (an empty config): host metrics still work.
        ensureError = messageOf(error);
      }
    }
    return getConfig();
  }

  async function emit(event: CycleEvent) {
    for (const listener of listeners) {
      try {
        await listener(event);
      } catch (error) {
        const at = now();
        if (listenerErrorLoggedAt === null || at - listenerErrorLoggedAt >= 60_000) {
          listenerErrorLoggedAt = at;
          log(`collector cycle listener failed: ${messageOf(error)}`);
        }
      }
    }
  }

  async function collectSnapshot() {
    const config = await loadConfig();
    const apps = mapServicesToApps(config);
    const reading = host.read();
    // Starts, restarts or drops checks when services.json changed; their results feed the container status below.
    checks.sync(config);
    const containers = await collectContainers({ run: runDocker, apps, checks: checks.feed(), now });
    // Checked after the Docker calls (which take a second or two), so a request that arrives meanwhile counts.
    const processes = uiActive() ? await host.processes(reading.system.memoryTotalBytes) : [];
    const at = now();
    latest = {
      generatedAt: new Date(at).toISOString(),
      hostname,
      dockerAvailable: containers.dockerAvailable,
      restartEnabled: restartEnabled(),
      system: reading.system,
      apps: containers.apps,
      processes,
    };
    lastSnapshotAt = at;
    minutes.add(at, reading.rated ? reading.system : null, containers.dockerAvailable ? containers.apps : null);
    await emit({ snapshot: latest, serviceMetrics, config, checks: checks.feed() });
  }

  async function writeHistory() {
    const rows = minutes.drain(now());
    if (!rows.length) return;
    const db = ensureStore();
    if (!db) {
      minutes.requeue(rows);
      return;
    }
    const written: typeof rows = [];
    try {
      for (const row of rows) {
        if (row.host) db.insertHostSample(row.host);
        if (row.containers.length) db.insertContainerSamples(row.containers);
        written.push(row);
      }
    } catch (error) {
      minutes.requeue(rows.filter((row) => !written.includes(row)));
      throw error;
    }
    lastHistoryWriteAt = now();
  }

  async function collectLogMetrics() {
    const config = await loadConfig();
    const apps = mapServicesToApps(config);
    const servicesById = new Map(config.services.map((service) => [service.id, service]));
    // Skip containers with nothing to report: request metrics turned off and not a worker.
    const ids = apps.filter((app) => app.role === "worker" || servicesById.get(app.serviceId)?.logs?.requestMetrics !== false).map((app) => app.id);
    const results = ids.length ? await readLogMetrics(ids) : [];
    const at = now();
    // Rebuilt from the current config each time, so removed services drop out.
    serviceMetrics = summarizeServiceMetrics(config, apps, results, at);
    lastLogMetricsAt = at;

    const rows: ServiceMetricsRow[] = [...serviceMetrics.values()]
      .filter((m) => m.reqPerMin !== null || m.heartbeatAgeS !== null)
      .map((m) => ({ ts: at, serviceId: m.serviceId, reqPerMin: m.reqPerMin, errorRate: m.errorRate, p95Ms: m.p95Ms, heartbeatAgeS: m.heartbeatAgeS }));
    if (!rows.length) return;
    ensureStore()?.insertServiceMetrics(rows);
  }

  async function maintain() {
    const db = ensureStore();
    if (!db) return;
    db.runMaintenance(now());
    lastMaintenanceAt = now();
  }

  scheduler.add("snapshot", intervals.snapshot, collectSnapshot);
  scheduler.add("history", intervals.history, writeHistory);
  scheduler.add("logMetrics", intervals.logMetrics, collectLogMetrics);
  scheduler.add("maintenance", intervals.maintenance, maintain);

  const collector = {
    /** Starts the schedule (idempotent) and runs the first snapshot straight away. */
    start() {
      if (scheduler.started) return;
      startedAt = now();
      scheduler.start();
      checks.start();
      ensureStore();
      // Maintenance also runs once at start, so retention holds even when the process never lives a full hour.
      void scheduler.run("snapshot").then(() => scheduler.run("maintenance"));
    },
    stop() {
      scheduler.stop();
      checks.stop();
    },
    /** The latest snapshot, without marking the UI as open. */
    latest: (): DashboardMetrics | undefined => latest,
    /** The latest per-service log metrics. */
    serviceMetrics: (): ReadonlyMap<string, ServiceLogMetrics> => serviceMetrics,
    /** Runs a snapshot now (or joins the one running) and returns it. */
    async refresh(): Promise<DashboardMetrics | undefined> {
      await scheduler.run("snapshot");
      return latest;
    },
    /**
     * For `/api/metrics`: marks the UI as open (so processes are collected) and returns the latest snapshot.
     * Collects one first when there is none yet, or when the UI was closed and the snapshot has no processes.
     */
    async getMetrics(): Promise<DashboardMetrics> {
      const wasActive = uiActive();
      lastRequestAt = now();
      if (!latest || (!wasActive && !latest.processes.length)) await scheduler.run("snapshot");
      if (!latest) throw new Error(scheduler.status().snapshot?.lastError?.message ?? "No snapshot yet");
      return latest;
    },
    /** Subscribes to every 15 s cycle (the alert engine). Returns an unsubscribe function. */
    onCycle(listener: CycleListener): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Runs one job now (tests, diagnostics). */
    runJob: (name: "snapshot" | "history" | "logMetrics" | "maintenance") => scheduler.run(name),
    status(): CollectorStatus {
      return {
        started: scheduler.started,
        startedAt: iso(startedAt),
        uiActive: uiActive(),
        lastSnapshotAt: iso(lastSnapshotAt),
        lastHistoryWriteAt: iso(lastHistoryWriteAt),
        lastLogMetricsAt: iso(lastLogMetricsAt),
        lastMaintenanceAt: iso(lastMaintenanceAt),
        pendingMinutes: minutes.pendingCount,
        jobs: scheduler.status(),
        store: { open: store !== null, path: store?.path ?? null, error: storeError, lastAttemptAt: iso(storeAttemptAt) },
        config: { ...configStatus(), ensureError },
      };
    },
  };
  return collector;
}

export type Collector = ReturnType<typeof createCollector>;

const globalForCollector = globalThis as typeof globalThis & { __obsyCollector?: Collector };

/** The process-wide collector (survives module reloads and separate bundles in one process). Not started. */
export function getCollector(): Collector {
  return (globalForCollector.__obsyCollector ??= createCollector());
}

/** Starts the process-wide collector once. Called from `instrumentation.ts` and, as a fallback, by `/api/metrics`. */
export function startCollector(): Collector {
  const collector = getCollector();
  collector.start();
  return collector;
}
