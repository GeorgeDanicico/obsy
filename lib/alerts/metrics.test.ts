import { describe, expect, it } from "vitest";
import { DEFAULT_RULES } from "./defaults";
import { METRIC_IDS, METRICS, observeCycle, readMetric, RestartHistory } from "./metrics";
import { cycle, T0 } from "./testing";

describe("metric catalogue", () => {
  it("lists every metric once with a label, unit, scope and default threshold", () => {
    expect(METRICS.map((metric) => metric.id)).toEqual([...METRIC_IDS]);
    for (const metric of METRICS) {
      expect(metric.label).not.toBe("");
      expect(Number.isFinite(metric.defaultThreshold)).toBe(true);
      expect(["host", "service", "container", "check"]).toContain(metric.scope);
    }
    for (const rule of DEFAULT_RULES) for (const part of rule.parts) expect(METRIC_IDS).toContain(part.metric);
  });
});

describe("readMetric", () => {
  const input = (options: Parameters<typeof cycle>[0]) => observeCycle(cycle(options), options.at, new RestartHistory());

  it("reads host metrics", () => {
    const i = input({ at: T0, system: { cpuPercent: 42, memoryPercent: 61, diskUsedBytes: 30, diskTotalBytes: 120, loadAverage: 1.5 } });
    const host = { kind: "host" } as const;
    expect(readMetric("host.cpu.percent", host, i)).toEqual({ value: 42, eligible: true });
    expect(readMetric("host.memory.percent", host, i)?.value).toBe(61);
    expect(readMetric("host.disk.percent", host, i)?.value).toBe(25);
    expect(readMetric("host.load1", host, i)?.value).toBe(1.5);
    expect(readMetric("docker.available", host, i)?.value).toBe(1);
    expect(readMetric("host.disk.percent", host, input({ at: T0, system: { diskTotalBytes: 0 } }))).toBeUndefined();
  });

  it("reads container metrics; everything Docker-based is unknown while Docker is down", () => {
    const target = { kind: "container", serviceId: "obsy", container: "obsy-obsy-1" } as const;
    const up = input({ at: T0, apps: { "obsy-obsy-1": { cpuPercent: 12, memoryBytes: 500, memoryLimitBytes: 1000 } } });
    expect(readMetric("container.running", target, up)?.value).toBe(1);
    expect(readMetric("container.cpu.percent", target, up)?.value).toBe(12);
    expect(readMetric("container.memory.percent_of_limit", target, up)?.value).toBe(50);
    expect(readMetric("container.restarts_10m", target, up)?.value).toBe(0);
    const down = input({ at: T0, dockerAvailable: false });
    for (const metric of ["container.running", "container.cpu.percent", "container.memory.percent_of_limit", "container.restarts_10m"] as const) {
      expect(readMetric(metric, target, down)).toBeUndefined();
    }
    expect(readMetric("docker.available", { kind: "host" }, down)?.value).toBe(0);
    expect(readMetric("service.p95_ms", { kind: "service", serviceId: "obsy" }, input({ at: T0, dockerAvailable: false, serviceMetrics: { obsy: { p95Ms: 10 } } }))).toBeUndefined();
  });

  it("container.up: 0 when stopped, missing or Docker-unhealthy; starting and degraded-by-check stay up", () => {
    const target = { kind: "container", serviceId: "obsy", container: "obsy-obsy-1" } as const;
    const up = (app: Record<string, unknown>) => readMetric("container.up", target, input({ at: T0, apps: { "obsy-obsy-1": app } }))?.value;
    expect(up({})).toBe(1);
    expect(up({ health: "starting" })).toBe(1);
    expect(up({ status: "degraded", health: "healthy" })).toBe(1);
    expect(up({ status: "degraded", health: "unhealthy" })).toBe(0);
    expect(up({ status: "offline" })).toBe(0);
    expect(up({ status: "unknown" })).toBe(0);
    expect(readMetric("container.running", target, input({ at: T0, apps: { "obsy-obsy-1": { status: "degraded", health: "unhealthy" } } }))?.value).toBe(1);
    expect(readMetric("container.up", target, input({ at: T0, dockerAvailable: false }))).toBeUndefined();
  });

  it("reads check metrics from the feed only", () => {
    const check = { kind: "check", serviceId: "expense-tracker", checkId: "home", check: { id: "home", type: "http", url: "https://x/" } } as const;
    const withFeed = input({ at: T0, checks: [{ serviceId: "expense-tracker", checkId: "home", at: T0, ok: true, latencyMs: 120, consecutiveFailures: 0, tlsDaysLeft: 9 }] });
    expect(readMetric("check.tls_days_left", check, withFeed)?.value).toBe(9);
    expect(readMetric("check.latency_ms", check, withFeed)?.value).toBe(120);
    expect(readMetric("check.ok", check, withFeed)?.value).toBe(1);
    const stale = input({ at: T0 + 11 * 60_000, checks: [{ serviceId: "expense-tracker", checkId: "home", at: T0, ok: true, consecutiveFailures: 0 }] });
    expect(readMetric("check.ok", check, stale)).toBeUndefined();
    const none = input({ at: T0 });
    expect(readMetric("check.ok", check, none)).toBeUndefined();
    expect(readMetric("check.latency_ms", check, none)).toBeUndefined();
  });
});

describe("RestartHistory", () => {
  it("is bounded and handles counter resets", () => {
    const history = new RestartHistory();
    for (let i = 0; i < 200; i += 1) history.record("c", T0 + i * 1_000, i);
    expect(history.restartsWithin("c", T0 + 199_000)).toBe(63); // 64 samples kept
    const reset = new RestartHistory();
    reset.record("c", T0, 10);
    reset.record("c", T0 + 15_000, 0); // recreated
    reset.record("c", T0 + 30_000, 2);
    expect(reset.restartsWithin("c", T0 + 30_000)).toBe(2);
    reset.retain(new Set());
    expect(reset.size).toBe(0);
  });
});
