import { afterEach, describe, expect, it } from "vitest";
import { createCollector } from "../collector/collector";
import { testConfig } from "../collector/testing";
import type { DashboardMetrics } from "../collector/snapshot";
import { system } from "../collector/testing";
import { DAY_MS } from "../store/schema";
import { openStore } from "../store/store";
import type { Store } from "../store/types";
import { buildHistory, buildStatus, type StatusDeps } from "./build";
import { containerStatus, overallStatus, worstStatus } from "./derive";
import { parseHistoryParams } from "./range";

const NOW = Date.UTC(2026, 10, 28, 12, 0, 0);
const MIN = 60_000;

let store: Store | undefined;
afterEach(() => {
  store?.close();
  store = undefined;
});

function app(id: string, container: string, serviceId: string, status: "live" | "degraded" | "offline" | "unknown") {
  return {
    id, name: id, container, serviceId, role: "web", status, health: "none", cpuPercent: 2, memoryBytes: 10, memoryLimitBytes: 100, memoryPercent: 10,
    networkRxBytes: 0, networkTxBytes: 0, blockReadBytes: 0, blockWriteBytes: 0, uptimeSeconds: 99, restartCount: 1, image: "x", lastChecked: "",
  } as DashboardMetrics["apps"][number];
}

function snapshot(statuses: Record<string, "live" | "degraded" | "offline" | "unknown">): DashboardMetrics {
  return {
    generatedAt: new Date(NOW).toISOString(), hostname: "vps", dockerAvailable: true, restartEnabled: false, system: system(),
    apps: [
      app("expense-tracker", "expense-tracker-web", "expense-tracker", statuses["expense-tracker-web"] ?? "live"),
      { ...app("expense-tracker-worker", "expense-tracker-worker", "expense-tracker", statuses["expense-tracker-worker"] ?? "live"), role: "worker" },
      app("obsy", "obsy-obsy-1", "obsy", statuses["obsy-obsy-1"] ?? "live"),
    ],
    processes: [],
  };
}

function deps(overrides: Partial<StatusDeps> = {}, snap: DashboardMetrics | undefined = snapshot({})): StatusDeps {
  store = openStore(":memory:");
  const collector = createCollector({ openStore: () => store!, getConfig: async () => testConfig, log: () => {} });
  return {
    now: () => NOW,
    getSnapshot: async () => snap,
    serviceMetrics: () => new Map(),
    collectorStatus: () => collector.status(),
    getConfig: async () => testConfig,
    getStore: () => store!,
    ...overrides,
  };
}

function seedContainer(container: string, from: number, to: number, running: (ts: number) => boolean) {
  const rows = [];
  for (let ts = from; ts <= to; ts += MIN) rows.push({ ts, container, cpu: 1, mem: 1, memLimit: 2, running: running(ts), restarts: 0 });
  store!.insertContainerSamples(rows);
}

describe("derivations", () => {
  it("maps container status to service status", () => {
    expect([containerStatus("live"), containerStatus("degraded"), containerStatus("offline"), containerStatus("unknown"), containerStatus(undefined)]).toEqual(["up", "degraded", "down", "unknown", "unknown"]);
  });
  it("takes the worst status", () => {
    expect(worstStatus(["up", "unknown"])).toBe("unknown");
    expect(worstStatus(["up", "degraded", "unknown"])).toBe("degraded");
    expect(worstStatus(["degraded", "down", "up"])).toBe("down");
    expect(worstStatus([])).toBe("unknown");
  });
  it("derives the overall status", () => {
    expect(overallStatus([])).toBe("unknown");
    expect(overallStatus(["unknown", "unknown"])).toBe("unknown");
    expect(overallStatus(["up", "up"])).toBe("operational");
    expect(overallStatus(["up", "degraded"])).toBe("degraded");
    expect(overallStatus(["up", "down", "degraded"])).toBe("down");
    // One service without data must not turn a healthy page into "waiting for the first measurements".
    expect(overallStatus(["up", "unknown"])).toBe("operational");
    expect(overallStatus(["unknown", "degraded"])).toBe("degraded");
  });
});

describe("buildStatus", () => {
  it("builds services in config order with container statuses and counts", async () => {
    const d = deps({}, snapshot({ "expense-tracker-worker": "offline" }));
    const status = await buildStatus(d);
    expect(status.overall).toBe("down");
    expect(status.services.map((s) => [s.id, s.status])).toEqual([["expense-tracker", "down"], ["obsy", "up"]]);
    expect(status.counts).toEqual({ services: 2, up: 1, degraded: 0, down: 1, unknown: 0 });
    expect(status.services[0].containers.map((c) => [c.id, c.status, c.restarts, c.uptime])).toEqual([["expense-tracker", "up", 1, 99], ["expense-tracker-worker", "down", 1, 99]]);
    expect(status.services[0].accent).toBe("violet");
    expect(status.host.cpuPercent).toBe(10);
    expect(status.hostname).toBe("vps");
    expect(status.incidents).toEqual([]);
    expect(status.collector.store.open).toBe(false);
    expect(JSON.stringify(status.collector)).not.toMatch(/services\.json|\/home/);
  });

  it("is unknown without a snapshot", async () => {
    const status = await buildStatus(deps({ getSnapshot: async () => undefined }));
    expect(status.overall).toBe("unknown");
    expect(status.dockerAvailable).toBe(false);
  });

  it("includes the 24 h host history with memory and disk as percentages", async () => {
    const d = deps();
    for (let i = 0; i < 60; i++) store!.insertHostSample({ ts: NOW - i * 20 * MIN, cpu: 10, memUsed: 50, memTotal: 200, diskUsed: 10, diskTotal: 100, netRx: 3, netTx: 4, load1: 1 });
    const { host } = await buildStatus(d);
    expect(host.history.points.length).toBeGreaterThan(10);
    expect(host.history.points.length).toBeLessThanOrEqual(97);
    expect(host.history.points[0]).toMatchObject({ cpu: 10, memory: 25, disk: 10, network: 7 });
  });

  it("derives uptime from container samples when a service has no checks", async () => {
    const d = deps();
    // obsy-obsy-1 ran for the whole last day; the worker was down for the last 6 of 24 hours.
    seedContainer("obsy-obsy-1", NOW - DAY_MS, NOW, () => true);
    seedContainer("expense-tracker-web", NOW - DAY_MS, NOW, () => true);
    seedContainer("expense-tracker-worker", NOW - DAY_MS, NOW, (ts) => ts < NOW - 6 * 3_600_000);
    const status = await buildStatus(d);
    const [et, obsy] = status.services;
    expect(obsy.uptimeSource).toBe("containers");
    expect(obsy.uptime.h24).toBeCloseTo(100, 5);
    expect(et.uptime.h24).toBeGreaterThan(70);
    expect(et.uptime.h24).toBeLessThan(80);
    expect(obsy.uptimeBars).toHaveLength(90);
    // From container samples: no check counts, so the tooltip must not claim "no failed checks".
    expect(obsy.uptimeBars.at(-1)).toEqual({ day: "2026-11-28", percent: 100, total: 0, ok: 0 });
    expect(obsy.uptimeBars[0].percent).toBeNull();
    expect(obsy.responseTime24h).toEqual([]);
  });

  it("uses check results when present: latest checks, uptime, bars and response times", async () => {
    const d = deps();
    for (let i = 0; i < 10; i++) store!.insertCheckResult({ ts: NOW - (10 - i) * MIN, serviceId: "expense-tracker", checkId: "home", ok: i !== 3, latencyMs: 100 + i, statusCode: 200 });
    store!.insertCheckResult({ ts: NOW - MIN, serviceId: "expense-tracker", checkId: "removed", ok: false });
    const status = await buildStatus(d);
    const et = status.services[0];
    expect(et.uptimeSource).toBe("checks");
    expect(et.uptime.h24).toBeCloseTo(90, 5);
    expect(et.checks.map((c) => [c.id, c.ok, c.status])).toEqual([["home", true, "up"]]);
    // Bars are per service, so the lingering result of a removed check still counts there.
    expect(et.uptimeBars.at(-1)?.percent).toBeGreaterThan(0);
    // The day's check counts reach the tooltip (one failed "home" check, one failed removed check).
    expect(et.uptimeBars.at(-1)).toMatchObject({ total: 11, ok: 9 });
    expect(et.responseTime24h.length).toBeGreaterThan(0);
    expect(et.responseTime24h[0].avgLatencyMs).not.toBeNull();
  });

  it("marks a service down when its latest check failed", async () => {
    const d = deps();
    store!.insertCheckResult({ ts: NOW - MIN, serviceId: "expense-tracker", checkId: "home", ok: false, error: "timeout" });
    const status = await buildStatus(d);
    expect(status.services[0].status).toBe("down");
    expect(status.services[0].checks[0].error).toBe("timeout");
    expect(status.overall).toBe("down");
  });

  it("reports log metrics and incidents", async () => {
    const d = deps({ serviceMetrics: () => new Map([["obsy", { serviceId: "obsy", at: NOW, reqPerMin: 5, errorRate: 0.1, p95Ms: 80, heartbeatAgeS: 3, heartbeatStale: false, partial: false }]]) });
    store!.insertAlertEvent({ id: "e1", ruleId: "r", target: "obsy", severity: "warning", state: "firing", value: 1, threshold: 0, message: "m", source: "s", startedAt: NOW - MIN, resolvedAt: null });
    const status = await buildStatus(d);
    expect(status.services[1].logMetrics).toEqual({ reqPerMin: 5, errorRate: 0.1, p95: 80, heartbeatAgeS: 3, heartbeatStale: false, at: NOW });
    expect(status.services[0].logMetrics).toBeNull();
    expect(status.incidents.map((e) => e.id)).toEqual(["e1"]);
    expect(status.incidents[0].source).toBe("s");
  });
});

describe("parseHistoryParams", () => {
  const parse = (qs: string) => parseHistoryParams(new URLSearchParams(qs), NOW);
  const error = (qs: string) => {
    const r = parse(qs);
    return r.ok ? null : r.error;
  };

  it("converts ranges to windows", () => {
    for (const [range, ms] of [["1h", 3_600_000], ["24h", DAY_MS], ["7d", 7 * DAY_MS], ["30d", 30 * DAY_MS]] as const) {
      expect(parse(`scope=host&range=${range}`)).toEqual({ ok: true, query: { scope: "host", id: null, from: NOW - ms, to: NOW, points: 120 } });
    }
  });
  it("defaults to 24h and accepts from/to and points", () => {
    expect(parse("scope=service&id=obsy")).toMatchObject({ ok: true, query: { from: NOW - DAY_MS, to: NOW } });
    expect(parse("scope=check&id=obsy:home&from=1000&to=5000&points=10")).toEqual({ ok: true, query: { scope: "check", id: "obsy:home", from: 1000, to: 5000, points: 10 } });
  });
  it("rejects bad input", () => {
    expect(error("")).toMatch(/scope/);
    expect(error("scope=nope")).toMatch(/scope/);
    expect(error("scope=container")).toMatch(/id is required/);
    expect(error("scope=container&id=a'%20OR%201=1")).toMatch(/valid identifier/);
    expect(error("scope=container&id=../etc")).toMatch(/valid identifier/);
    expect(error("scope=check&id=obsy")).toMatch(/serviceId:checkId/);
    expect(error("scope=check&id=a:b:c")).toMatch(/serviceId:checkId/);
    expect(error("scope=service&id=obsy:home")).toMatch(/valid identifier/);
    expect(error("scope=host&id=obsy")).toMatch(/not used/);
    expect(error("scope=host&range=2h")).toMatch(/range/);
    expect(error("scope=host&range=1h&from=1&to=2")).toMatch(/either/);
    expect(error("scope=host&from=1")).toMatch(/together/);
    expect(error("scope=host&from=abc&to=5")).toMatch(/from must be a whole number/);
    expect(error("scope=host&from=-1&to=5")).toMatch(/whole number/);
    expect(error("scope=host&from=5&to=5")).toMatch(/before/);
    expect(error(`scope=host&from=0&to=${100 * DAY_MS}`)).toMatch(/90 days/);
    expect(error("scope=host&range=1h&points=0")).toMatch(/points/);
    expect(error("scope=host&range=1h&points=501")).toMatch(/points/);
    expect(error("scope=host&range=1h&points=1.5")).toMatch(/whole number/);
  });
});

describe("buildHistory", () => {
  const q = (scope: "host" | "container" | "service" | "check", id: string | null) => ({ scope, id, from: NOW - 3_600_000, to: NOW, points: 60 });

  it("returns host, container, service and check series", async () => {
    const d = deps();
    for (let i = 0; i < 30; i++) store!.insertHostSample({ ts: NOW - i * MIN, cpu: 5, memUsed: 1, memTotal: 2, diskUsed: 1, diskTotal: 2, netRx: 1, netTx: 1, load1: 1 });
    seedContainer("expense-tracker-worker", NOW - 30 * MIN, NOW, () => true);
    store!.insertServiceMetrics([{ ts: NOW - MIN, serviceId: "expense-tracker", reqPerMin: 3, errorRate: 0, p95Ms: 10, heartbeatAgeS: 1 }]);
    store!.insertCheckResult({ ts: NOW - MIN, serviceId: "expense-tracker", checkId: "home", ok: true, latencyMs: 20 });

    const host = await buildHistory(q("host", null), d);
    expect(host.ok && (host.body.series.host as unknown[]).length).toBeGreaterThan(0);
    const container = await buildHistory(q("container", "expense-tracker-worker"), d);
    expect(container.ok && container.body.series.container).toBe("expense-tracker-worker");
    const service = await buildHistory(q("service", "expense-tracker"), d);
    expect(service.ok).toBe(true);
    if (service.ok) {
      expect((service.body.series.logMetrics as unknown[]).length).toBe(1);
      const containers = service.body.series.containers as { id: string; samples: unknown[] }[];
      expect(containers.map((c) => c.id)).toEqual(["expense-tracker", "expense-tracker-worker"]);
      expect(containers[1].samples.length).toBeGreaterThan(0);
    }
    const check = await buildHistory(q("check", "expense-tracker:home"), d);
    expect(check.ok && (check.body.series.checks as unknown[]).length).toBe(1);
  });

  it("answers 404 for unknown ids and 503 without a store", async () => {
    const d = deps();
    expect(await buildHistory(q("container", "nope"), d)).toMatchObject({ ok: false, status: 404 });
    expect(await buildHistory(q("service", "nope"), d)).toMatchObject({ ok: false, status: 404 });
    expect(await buildHistory(q("check", "obsy:home"), d)).toMatchObject({ ok: false, status: 404 });
    expect(await buildHistory(q("host", null), { ...d, getStore: () => null })).toMatchObject({ ok: false, status: 503 });
  });
});

