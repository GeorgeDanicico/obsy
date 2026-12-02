import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppLogMetrics } from "../logs/metrics";
import { openStore } from "../store/store";
import type { Store } from "../store/types";
import { createCollector, summarizeServiceMetrics, type CollectorDeps } from "./collector";
import { mapServicesToApps } from "./apps";
import { fakeDocker, fakeHost, system, testConfig } from "./testing";
import type { CheckRunner } from "./checks";
import type { CheckResultFeed, CheckResultFeedEntry, CycleEvent } from "./snapshot";

const T0 = Date.parse("2026-11-27T12:00:00.000Z");

const containers = {
  "expense-tracker-web": { running: true },
  "expense-tracker-worker": { running: true },
  "obsy-obsy-1": { running: true, health: "healthy", restarts: 2 },
};

let stores: Store[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(() => {
  vi.useRealTimers();
  for (const store of stores) store.close();
  stores = [];
});

function memoryStore() {
  const store = openStore(":memory:");
  stores.push(store);
  return store;
}

/** A stand-in checks job: records what it is given and serves a fixed feed. */
function fakeChecks(entries: CheckResultFeedEntry[] = []) {
  const feed = new Map(entries.map((entry) => [`${entry.serviceId}:${entry.checkId}`, entry]));
  return { sync: vi.fn(), start: vi.fn(), stop: vi.fn(), feed: vi.fn(() => feed as CheckResultFeed), runNow: vi.fn(), status: vi.fn() } as unknown as CheckRunner & { sync: ReturnType<typeof vi.fn>; start: ReturnType<typeof vi.fn> };
}

const homeResult = (ok: boolean): CheckResultFeedEntry => ({ serviceId: "expense-tracker", checkId: "home", at: 0, ok, consecutiveFailures: ok ? 0 : 1 });

function setup(overrides: CollectorDeps = {}) {
  const docker = fakeDocker(containers);
  const { host, processes } = fakeHost();
  const store = memoryStore();
  const checks = fakeChecks();
  const readLogMetrics = vi.fn(async (ids: string[]): Promise<AppLogMetrics[]> =>
    ids.map((id) =>
      id === "expense-tracker-worker"
        ? { id, ok: true, partial: false, requests: null, heartbeat: { lastTickAt: null, ageSeconds: 12, stale: false } }
        : { id, ok: true, partial: false, requests: { windowMinutes: 15, requests: 30, perMinute: 2, errors: 3, errorRate: 0.1, rateLimited: 0, p50: 10, p95: 120, routes: [], groupedRoutes: 0 }, heartbeat: null },
    ),
  );
  const log = vi.fn();
  const collector = createCollector({
    runDocker: docker.run,
    host,
    checks,
    getConfig: async () => testConfig,
    ensureConfig: async () => ({ created: false }),
    configStatus: () => ({ path: "/tmp/services.json", loadedAt: null }),
    openStore: () => store,
    readLogMetrics,
    hostname: "vps",
    restartEnabled: () => true,
    log,
    ...overrides,
  });
  return { collector, docker, processes, store, checks, readLogMetrics, log };
}

describe("collector snapshot", () => {
  it("collects one snapshot on demand when there is none yet, shared by concurrent callers", async () => {
    const { collector, docker } = setup();
    expect(collector.latest()).toBeUndefined();
    const [a, b] = await Promise.all([collector.getMetrics(), collector.getMetrics()]);
    expect(a).toBe(b);
    expect(docker.calls.filter((args) => args[0] === "inspect")).toHaveLength(1);
    // One inspect for all containers, one stats for the running ones.
    expect(docker.calls.find((args) => args[0] === "inspect")?.slice(-3)).toEqual(["expense-tracker-web", "expense-tracker-worker", "obsy-obsy-1"]);
    expect(docker.calls.filter((args) => args[0] === "stats")).toHaveLength(1);

    expect(a).toMatchObject({ hostname: "vps", dockerAvailable: true, restartEnabled: true, system: { cpuPercent: 10 } });
    expect(a.apps.map((app) => [app.id, app.container, app.status])).toEqual([
      ["expense-tracker", "expense-tracker-web", "live"],
      ["expense-tracker-worker", "expense-tracker-worker", "live"],
      ["obsy", "obsy-obsy-1", "live"],
    ]);
    expect(a.apps[2]).toMatchObject({ health: "healthy", restartCount: 2, cpuPercent: 1.5, memoryBytes: 100 * 1024 ** 2, image: "obsy-obsy-1:latest" });
  });

  it("uses the main container's latest http check result for live/degraded, and Docker state for the rest", async () => {
    const checks = fakeChecks([homeResult(false)]);
    const docker = fakeDocker({ "expense-tracker-web": { running: true }, "expense-tracker-worker": { running: false }, "obsy-obsy-1": { running: true, health: "unhealthy" } });
    const { collector } = setup({ checks, runDocker: docker.run });
    const metrics = await collector.getMetrics();
    expect(metrics.apps.map((app) => app.status)).toEqual(["degraded", "offline", "degraded"]);
    // The collector hands the config to the checks job and makes no probe of its own.
    expect(checks.sync).toHaveBeenCalledWith(testConfig);
    // Only running containers are asked for stats.
    expect(docker.calls.find((args) => args[0] === "stats")?.slice(-2)).toEqual(["expense-tracker-web", "obsy-obsy-1"]);
  });

  it("a passing check keeps the container live, and no result yet falls back to Docker state", async () => {
    const passing = setup({ checks: fakeChecks([homeResult(true)]) });
    expect((await passing.collector.getMetrics()).apps[0].status).toBe("live");
    const none = setup();
    expect((await none.collector.getMetrics()).apps[0].status).toBe("live");
  });

  it("passes the check feed to cycle listeners and starts/stops the checks job with the collector", async () => {
    const checks = fakeChecks([homeResult(true)]);
    const { collector } = setup({ checks });
    const listener = vi.fn();
    collector.onCycle(listener);
    await collector.refresh();
    expect(listener.mock.calls[0][0].checks.get("expense-tracker:home")).toMatchObject({ ok: true });
    collector.start();
    expect(checks.start).toHaveBeenCalledTimes(1);
    collector.stop();
    expect(checks.stop).toHaveBeenCalledTimes(1);
  });

  it("shows apps as unknown when Docker is down, and a missing container as not found", async () => {
    const down = setup({ runDocker: fakeDocker({}, { down: true }).run });
    const metrics = await down.collector.getMetrics();
    expect(metrics.dockerAvailable).toBe(false);
    expect(metrics.apps.every((app) => app.status === "unknown" && app.error === "Docker is not available")).toBe(true);

    const missing = setup({ runDocker: fakeDocker({ "obsy-obsy-1": { running: true } }).run });
    const partial = await missing.collector.getMetrics();
    expect(partial.dockerAvailable).toBe(true);
    expect(partial.apps.map((app) => [app.id, app.status, app.error])).toEqual([
      ["expense-tracker", "unknown", "Container not found"],
      ["expense-tracker-worker", "unknown", "Container not found"],
      ["obsy", "live", undefined],
    ]);
  });

  it("runs every 15 s from start(), and collects processes only while the UI asked in the last minute", async () => {
    const { collector, processes } = setup();
    collector.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(collector.latest()).toBeDefined();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(processes).not.toHaveBeenCalled();
    expect(collector.latest()?.processes).toEqual([]);

    // The UI opens: the snapshot has no processes, so this request collects a fresh one.
    const opened = await collector.getMetrics();
    expect(opened.processes).toHaveLength(1);
    expect(processes).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(processes).toHaveBeenCalledTimes(4);
    expect(collector.status().uiActive).toBe(true);

    // No request for over a minute: back to skipping.
    await vi.advanceTimersByTimeAsync(60_000);
    const calls = processes.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(processes.mock.calls.length).toBe(calls);
    expect(collector.status().uiActive).toBe(false);
    collector.stop();
  });

  it("keeps the loop alive when a cycle fails, and reports the error in status()", async () => {
    let fail = true;
    const { collector } = setup({
      getConfig: async () => {
        if (fail) throw new Error("config exploded");
        return testConfig;
      },
    });
    collector.start();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(collector.latest()).toBeUndefined();
    expect(collector.status().jobs.snapshot.lastError?.message).toBe("config exploded");
    await expect(collector.getMetrics()).rejects.toThrow("config exploded");

    fail = false;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(collector.latest()).toBeDefined();
    expect(collector.status().jobs.snapshot.lastError).toBeNull();
    collector.stop();
  });

  it("calls onCycle listeners with the snapshot and the latest service metrics; a failing listener is isolated", async () => {
    const { collector, log } = setup();
    const events: CycleEvent[] = [];
    collector.onCycle(() => {
      throw new Error("listener bug");
    });
    const off = collector.onCycle((event) => {
      events.push(event);
    });
    await collector.runJob("logMetrics");
    await collector.refresh();
    expect(events).toHaveLength(1);
    expect(events[0].snapshot).toBe(collector.latest());
    expect(events[0].serviceMetrics.get("expense-tracker")).toMatchObject({ reqPerMin: 2, errorRate: 0.1, p95Ms: 120, heartbeatAgeS: 12, heartbeatStale: false });
    expect(log.mock.calls.some(([message]) => String(message).includes("listener bug"))).toBe(true);
    off();
    await collector.refresh();
    expect(events).toHaveLength(1);
  });
});

describe("collector history", () => {
  it("writes one averaged host row and container rows per minute", async () => {
    let cpu = 0;
    const { host } = fakeHost(() => system({ cpuPercent: (cpu += 10) }));
    const { collector, store } = setup({ host });
    collector.start();
    // Samples at 0, 15, 30, 45 s (cpu 10..40), then the minute closes.
    await vi.advanceTimersByTimeAsync(60_000);
    await collector.runJob("history");
    const rows = store.queryHostHistory({ from: T0 - 60_000, to: T0 + 120_000, points: 1000, now: T0 + 120_000 });
    const points = rows.filter((row) => row.cpu !== null);
    expect(points).toHaveLength(1);
    expect(points[0]).toMatchObject({ ts: T0, cpu: 25 });
    expect(store.dbStats().rows.container_samples).toBe(3);
    expect(collector.status().lastHistoryWriteAt).not.toBeNull();
    collector.stop();
  });

  it("writes per-service log metrics", async () => {
    const { collector, store, readLogMetrics } = setup();
    await collector.runJob("logMetrics");
    expect(readLogMetrics).toHaveBeenCalledWith(["expense-tracker", "expense-tracker-worker", "obsy"]);
    expect(store.dbStats().rows.service_metrics).toBe(2);
    const history = store.queryServiceMetricsHistory({ serviceId: "expense-tracker", from: T0 - 60_000, to: T0 + 60_000, points: 1000, now: T0 + 60_000 });
    expect(history.find((row) => row.reqPerMin !== null)).toMatchObject({ reqPerMin: 2, errorRate: 0.1, p95Ms: 120, heartbeatAgeS: 12 });
  });

  it("keeps collecting in memory when obsy.db cannot be opened, and retries every 5 minutes", async () => {
    const good = memoryStore();
    let attempts = 0;
    const openStore = vi.fn(() => {
      attempts += 1;
      if (attempts < 3) throw new Error("EROFS: read-only file system");
      return good;
    });
    const { collector } = setup({ openStore });
    collector.start();
    expect(collector.status().store).toMatchObject({ open: false, error: "EROFS: read-only file system" });
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(openStore).toHaveBeenCalledTimes(1);
    expect(collector.latest()).toBeDefined();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(openStore).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(openStore).toHaveBeenCalledTimes(3);
    expect(collector.status().store).toMatchObject({ open: true, error: null });
    // At most a couple of buffered minutes survive the outage.
    expect(good.dbStats().rows.host_samples).toBeLessThanOrEqual(3);
    expect(good.dbStats().rows.host_samples).toBeGreaterThan(0);
    collector.stop();
  });

  it("runs maintenance after the first snapshot and then hourly", async () => {
    const store = memoryStore();
    const runMaintenance = vi.spyOn(store, "runMaintenance");
    const { collector } = setup({ openStore: () => store });
    collector.start();
    // Retention must not depend on the process living a full hour (restarts, deploys, OOM kills).
    await vi.advanceTimersByTimeAsync(1_000);
    expect(runMaintenance).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(runMaintenance).toHaveBeenCalledTimes(2);
    collector.stop();
  });
});

describe("summarizeServiceMetrics", () => {
  it("sums requests across containers, takes the worst p95 and heartbeat, and skips request metrics when turned off", () => {
    const config = {
      version: 2 as const,
      services: [
        { id: "a", name: "A", containers: [{ name: "a-web", role: "web" as const }, { name: "a-api", role: "other" as const }, { name: "a-worker", role: "worker" as const }] },
        { id: "b", name: "B", logs: { requestMetrics: false }, containers: [{ name: "b-web", role: "web" as const }] },
      ],
    };
    const apps = mapServicesToApps(config);
    const req = (requests: number, errors: number, p95: number) => ({ windowMinutes: 15, requests, perMinute: requests / 15, errors, errorRate: errors / requests, rateLimited: 0, p50: 1, p95, routes: [], groupedRoutes: 0 });
    const results: AppLogMetrics[] = [
      { id: "a", ok: true, partial: false, requests: req(30, 3, 100), heartbeat: null },
      { id: "a-a-api", ok: true, partial: true, requests: req(15, 0, 300), heartbeat: null },
      { id: "a-worker", ok: true, partial: false, requests: null, heartbeat: { lastTickAt: null, ageSeconds: null, stale: true } },
      { id: "b", ok: false, error: "nope" },
    ];
    const summary = summarizeServiceMetrics(config, apps, results, T0);
    expect(summary.get("a")).toEqual({ serviceId: "a", at: T0, reqPerMin: 3, errorRate: 3 / 45, p95Ms: 300, heartbeatAgeS: null, heartbeatStale: true, partial: true });
    expect(summary.get("b")).toMatchObject({ reqPerMin: null, errorRate: null, partial: true });
  });
});
