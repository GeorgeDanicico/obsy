// Assembles the /api/status and /api/history responses from injected sources (collector snapshot, store, config).

import { mapServicesToApps, type AppEntry } from "../collector/apps";
import type { CollectorStatus } from "../collector/collector";
import type { DashboardMetrics, ServiceLogMetrics } from "../collector/snapshot";
import type { Service, ServicesConfig } from "../config/types";
import type { CheckHistoryPoint, HistoryPoint, Store } from "../store/types";
import { DAY_MS } from "../store/schema";
import { containerStatus, minPercent, overallStatus, runningPercent, worstStatus } from "./derive";
import type { HistoryQuery } from "./range";
import type {
  CheckStatus, CollectorSummary, ContainerStatus, HistoryScope, HostPoint, HostStatus, IncidentSummary, ServiceReport, ServiceStatus, StatusResponse, UptimeBar, UptimeSummary,
} from "./types";

export type StatusDeps = {
  now: () => number;
  /** The cached snapshot (collecting one first if there is none yet). Undefined when none could be collected. */
  getSnapshot: () => Promise<DashboardMetrics | undefined>;
  serviceMetrics: () => ReadonlyMap<string, ServiceLogMetrics>;
  collectorStatus: () => CollectorStatus;
  getConfig: () => Promise<ServicesConfig>;
  /** The open store, or null while it is unavailable. */
  getStore: () => Store | null;
};

const HOUR_MS = 3_600_000;
const BAR_DAYS = 90;

const safely = <T>(fallback: T, fn: () => T): T => {
  try {
    return fn();
  } catch {
    return fallback;
  }
};

const pct = (used: number | null | undefined, total: number | null | undefined) => (typeof used === "number" && typeof total === "number" && total > 0 ? (used / total) * 100 : null);

export function hostPoints(points: readonly HistoryPoint[]): HostPoint[] {
  return points.map((p) => ({
    ts: p.ts,
    cpu: p.cpu ?? null,
    memory: pct(p.memUsed, p.memTotal),
    disk: pct(p.diskUsed, p.diskTotal),
    network: p.netRx === null && p.netTx === null ? null : (p.netRx ?? 0) + (p.netTx ?? 0),
  }));
}

function containerRunningPercent(store: Store, container: string, from: number, to: number, points: number, now: number): number | null {
  return runningPercent(store.queryContainerHistory({ container, from, to, points, now }));
}

/** Uptime of one service: check results when it has any in the window, else the share of time its containers ran. */
export function serviceUptime(store: Store | null, service: Service, containers: readonly string[], now: number): { uptime: UptimeSummary; source: "checks" | "containers" | null } {
  const empty: UptimeSummary = { h24: null, d7: null, d30: null };
  if (!store) return { uptime: empty, source: null };
  const windows = { h24: [DAY_MS, 96], d7: [7 * DAY_MS, 168], d30: [30 * DAY_MS, 120] } as const;
  const uptime = { ...empty };
  let source: "checks" | "containers" | null = null;
  for (const key of ["h24", "d7", "d30"] as const) {
    const [span, points] = windows[key];
    const from = now - span;
    if (service.checks?.length) {
      // Only the configured checks (results of removed checks linger until pruned).
      let total = 0;
      let ok = 0;
      for (const check of service.checks) {
        const r = safely(null, () => store.queryUptime({ serviceId: service.id, checkId: check.id, from, to: now }));
        total += r?.total ?? 0;
        ok += r?.ok ?? 0;
      }
      if (total > 0) {
        uptime[key] = (ok / total) * 100;
        source = "checks";
        continue;
      }
    }
    const value = minPercent(containers.map((c) => safely(null, () => containerRunningPercent(store, c, from, now, points, now))));
    uptime[key] = value;
    if (value !== null && source === null) source = "containers";
  }
  return { uptime, source };
}

const dayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** 90 daily bars, oldest first; check results first, container samples for days without any. */
export function serviceUptimeBars(store: Store | null, service: Service, containers: readonly string[], now: number): UptimeBar[] {
  const first = Math.floor(now / DAY_MS) * DAY_MS - (BAR_DAYS - 1) * DAY_MS;
  const days = Array.from({ length: BAR_DAYS }, (_, i) => dayKey(first + i * DAY_MS));
  const bars = new Map<string, number | null>(days.map((d) => [d, null]));
  const counts = new Map<string, { total: number; ok: number }>();
  if (store) {
    if (service.checks?.length) {
      for (const bar of safely([], () => store.queryUptimeBars({ serviceId: service.id, days: BAR_DAYS, now }))) {
        bars.set(bar.day, bar.percent);
        if (bar.percent !== null) counts.set(bar.day, { total: bar.total, ok: bar.ok });
      }
    }
    if (containers.length && [...bars.values()].some((v) => v === null)) {
      const perContainer = containers.map((c) => safely<HistoryPoint[]>([], () => store.queryContainerHistory({ container: c, from: first, to: now, points: BAR_DAYS, now })));
      for (const day of days) {
        if (bars.get(day) !== null) continue;
        const values = perContainer.map((points) => {
          const bucket = points.find((p) => dayKey(p.ts) === day);
          return typeof bucket?.running === "number" ? bucket.running * 100 : null;
        });
        bars.set(day, minPercent(values));
      }
    }
  }
  return days.map((day) => ({ day, percent: bars.get(day) ?? null, total: counts.get(day)?.total ?? 0, ok: counts.get(day)?.ok ?? 0 }));
}

function summarizeCollector(status: CollectorStatus): CollectorSummary {
  return {
    started: status.started,
    startedAt: status.startedAt,
    lastSnapshotAt: status.lastSnapshotAt,
    lastHistoryWriteAt: status.lastHistoryWriteAt,
    lastLogMetricsAt: status.lastLogMetricsAt,
    lastMaintenanceAt: status.lastMaintenanceAt,
    jobs: Object.fromEntries(
      Object.entries(status.jobs).map(([name, job]) => [name, { runs: job.runs, failures: job.failures, lastSuccessAt: job.lastSuccessAt, error: job.lastError?.message ?? null }]),
    ),
    store: { open: status.store.open, error: status.store.error },
    config: { loadedAt: status.config.loadedAt, error: status.config.lastError?.message ?? null, ensureError: status.config.ensureError },
  };
}

export function emptyHost(): HostStatus {
  return {
    cpuPercent: 0, cpuCores: 0, loadAverage: 0, memoryPercent: 0, memoryUsedBytes: 0, memoryTotalBytes: 0, diskPercent: 0, diskUsedBytes: 0, diskTotalBytes: 0,
    networkRxBytesPerSecond: 0, networkTxBytesPerSecond: 0, history: { from: 0, to: 0, points: [] },
  };
}

export async function buildStatus(deps: StatusDeps): Promise<StatusResponse> {
  const now = deps.now();
  const [snapshot, config] = await Promise.all([deps.getSnapshot(), deps.getConfig()]);
  const store = deps.getStore();
  const apps = mapServicesToApps(config);
  const metricsByApp = new Map((snapshot?.apps ?? []).map((app) => [app.id, app]));
  const logMetrics = deps.serviceMetrics();

  const from24 = now - DAY_MS;
  const host: HostStatus = snapshot
    ? { ...snapshot.system, history: { from: from24, to: now, points: [] } }
    : emptyHost();
  if (store) host.history.points = hostPoints(safely([], () => store.queryHostHistory({ from: from24, to: now, points: 96, now })));
  host.history.from = from24;
  host.history.to = now;

  const services: ServiceReport[] = config.services.map((service) => {
    const own = apps.filter((app) => app.serviceId === service.id);
    const containers: ContainerStatus[] = own.map((app: AppEntry) => {
      const m = metricsByApp.get(app.id);
      return {
        id: app.id,
        container: app.container,
        role: app.role,
        status: containerStatus(m?.status),
        cpu: m?.cpuPercent ?? null,
        memory: m?.memoryBytes ?? null,
        memoryLimit: m?.memoryLimitBytes ?? null,
        restarts: m?.restartCount ?? null,
        uptime: m?.uptimeSeconds ?? null,
      };
    });
    const configured = new Set((service.checks ?? []).map((c) => c.id));
    const checks: CheckStatus[] = store
      ? safely([], () => store.queryLatestCheckResults(service.id))
          .filter((r) => configured.has(r.checkId))
          .map((r) => ({ id: r.checkId, ok: r.ok, status: (r.ok ? "up" : "down") as ServiceStatus, ts: r.ts, latencyMs: r.latencyMs, statusCode: r.statusCode, error: r.error }))
      : [];
    const status = worstStatus([...containers.map((c) => c.status), ...checks.map((c) => c.status)]);
    const names = own.map((app) => app.container);
    const { uptime, source } = serviceUptime(store, service, names, now);
    const responseTime24h =
      store && service.checks?.length
        ? safely<CheckHistoryPoint[]>([], () => store.queryCheckHistory({ serviceId: service.id, from: from24, to: now, points: 96, now })).map((p) => ({ ts: p.ts, avgLatencyMs: p.avgLatencyMs }))
        : [];
    const lm = logMetrics.get(service.id);
    return {
      id: service.id,
      name: service.name,
      accent: service.accent ?? null,
      status,
      containers,
      checks,
      uptime,
      uptimeSource: source,
      uptimeBars: serviceUptimeBars(store, service, names, now),
      responseTime24h,
      logMetrics: lm ? { reqPerMin: lm.reqPerMin, errorRate: lm.errorRate, p95: lm.p95Ms, heartbeatAgeS: lm.heartbeatAgeS, heartbeatStale: lm.heartbeatStale, at: lm.at } : null,
    };
  });

  const counts = { services: services.length, up: 0, degraded: 0, down: 0, unknown: 0 };
  for (const s of services) counts[s.status] += 1;

  const incidents: IncidentSummary[] = store
    ? safely([], () => store.listAlertEvents({ limit: 10 })).map((e) => ({
        id: e.id, ruleId: e.ruleId, target: e.target, severity: e.severity, state: e.state, message: e.message, source: e.source, startedAt: e.startedAt, resolvedAt: e.resolvedAt,
      }))
    : [];

  return {
    generatedAt: new Date(now).toISOString(),
    hostname: snapshot?.hostname ?? "",
    dockerAvailable: snapshot?.dockerAvailable ?? false,
    overall: overallStatus(services.map((s) => s.status)),
    counts,
    host,
    services,
    incidents,
    collector: summarizeCollector(deps.collectorStatus()),
  };
}

// ---- history ----

export type HistoryResponse = {
  scope: HistoryScope;
  id: string | null;
  from: number;
  to: number;
  series: Record<string, unknown>;
};

export type HistoryResult = { ok: true; body: HistoryResponse } | { ok: false; status: 404 | 503; error: string };

export async function buildHistory(query: HistoryQuery, deps: Pick<StatusDeps, "now" | "getConfig" | "getStore">): Promise<HistoryResult> {
  const config = await deps.getConfig();
  const store = deps.getStore();
  if (!store) return { ok: false, status: 503, error: "History storage is unavailable" };
  const apps = mapServicesToApps(config);
  const now = deps.now();
  const range = { from: query.from, to: query.to, points: query.points, now };
  const head = { scope: query.scope, id: query.id, from: query.from, to: query.to };
  const done = (series: Record<string, unknown>): HistoryResult => ({ ok: true, body: { ...head, series } });

  switch (query.scope) {
    case "host":
      return done({ host: store.queryHostHistory(range) });
    case "container": {
      const app = apps.find((a) => a.id === query.id);
      if (!app) return { ok: false, status: 404, error: `unknown container id "${query.id}"` };
      return done({ container: app.container, samples: store.queryContainerHistory({ ...range, container: app.container }) });
    }
    case "service": {
      const service = config.services.find((s) => s.id === query.id);
      if (!service) return { ok: false, status: 404, error: `unknown service id "${query.id}"` };
      return done({
        logMetrics: store.queryServiceMetricsHistory({ ...range, serviceId: service.id }),
        containers: apps
          .filter((a) => a.serviceId === service.id)
          .map((a) => ({ id: a.id, container: a.container, role: a.role, samples: store.queryContainerHistory({ ...range, container: a.container }) })),
      });
    }
    case "check": {
      const [serviceId, checkId] = (query.id ?? "").split(":");
      const service = config.services.find((s) => s.id === serviceId);
      if (!service?.checks?.some((c) => c.id === checkId)) return { ok: false, status: 404, error: `unknown check id "${query.id}"` };
      return done({ checks: store.queryCheckHistory({ ...range, serviceId, checkId }) });
    }
  }
}
