import { describe, expect, it } from "vitest";
import { MAX_PENDING_MINUTES, MinuteAggregator } from "./minute";
import type { AppMetrics, SystemMetrics } from "./snapshot";

const T0 = Date.parse("2026-11-27T12:00:00.000Z");

function system(overrides: Partial<SystemMetrics>): SystemMetrics {
  return {
    cpuPercent: 0,
    cpuCores: 4,
    loadAverage: 0,
    memoryUsedBytes: 0,
    memoryTotalBytes: 1000,
    memoryPercent: 0,
    networkRxBytesPerSecond: 0,
    networkTxBytesPerSecond: 0,
    diskUsedBytes: 0,
    diskTotalBytes: 100,
    diskPercent: 0,
    ...overrides,
  };
}

function app(container: string, overrides: Partial<AppMetrics>): AppMetrics {
  return {
    id: container,
    name: container,
    container,
    serviceId: container,
    role: "web",
    status: "live",
    health: "none",
    cpuPercent: 0,
    memoryBytes: 0,
    memoryLimitBytes: 512,
    memoryPercent: 0,
    networkRxBytes: 0,
    networkTxBytes: 0,
    blockReadBytes: 0,
    blockWriteBytes: 0,
    uptimeSeconds: 0,
    restartCount: 0,
    image: "img",
    lastChecked: new Date(T0).toISOString(),
    ...overrides,
  };
}

describe("MinuteAggregator", () => {
  it("averages CPU, network and load over a minute and keeps the last memory, disk and restarts", () => {
    const agg = new MinuteAggregator();
    agg.add(T0 + 0, system({ cpuPercent: 10, networkRxBytesPerSecond: 100, networkTxBytesPerSecond: 10, loadAverage: 1, memoryUsedBytes: 100, diskUsedBytes: 10 }), [app("web", { cpuPercent: 4, memoryBytes: 100, restartCount: 0 })]);
    agg.add(T0 + 15_000, system({ cpuPercent: 20, networkRxBytesPerSecond: 200, networkTxBytesPerSecond: 20, loadAverage: 2, memoryUsedBytes: 200, diskUsedBytes: 20 }), [app("web", { cpuPercent: 8, memoryBytes: 200, restartCount: 1 })]);
    agg.add(T0 + 30_000, system({ cpuPercent: 30, networkRxBytesPerSecond: 300, networkTxBytesPerSecond: 30, loadAverage: 3, memoryUsedBytes: 300, diskUsedBytes: 30 }), [app("web", { cpuPercent: 12, memoryBytes: 300, restartCount: 1 })]);
    agg.add(T0 + 45_000, system({ cpuPercent: 40, networkRxBytesPerSecond: 400, networkTxBytesPerSecond: 40, loadAverage: 4, memoryUsedBytes: 400, diskUsedBytes: 40 }), [app("web", { cpuPercent: 16, memoryBytes: 400, restartCount: 2 })]);

    // Still inside the minute: nothing to write yet.
    expect(agg.drain(T0 + 50_000)).toEqual([]);

    const [rows] = agg.drain(T0 + 61_000);
    expect(rows.ts).toBe(T0);
    expect(rows.host).toEqual({ ts: T0, cpu: 25, memUsed: 400, memTotal: 1000, diskUsed: 40, diskTotal: 100, netRx: 250, netTx: 25, load1: 2.5 });
    expect(rows.containers).toEqual([{ ts: T0, container: "web", cpu: 10, mem: 400, memLimit: 512, running: true, restarts: 2 }]);
    expect(agg.drain(T0 + 120_000)).toEqual([]);
  });

  it("closes a minute when a sample of the next minute arrives, and only counts samples of that minute", () => {
    const agg = new MinuteAggregator();
    agg.add(T0 + 50_000, system({ cpuPercent: 10 }), []);
    agg.add(T0 + 65_000, system({ cpuPercent: 90 }), []);
    expect(agg.pendingCount).toBe(1);
    const rows = agg.drain(T0 + 70_000);
    expect(rows.map((row) => [row.ts, row.host?.cpu])).toEqual([[T0, 10]]);
    expect(agg.drain(T0 + 125_000).map((row) => [row.ts, row.host?.cpu])).toEqual([[T0 + 60_000, 90]]);
  });

  it("records a stopped container with no CPU or memory, and skips containers Docker could not see", () => {
    const agg = new MinuteAggregator();
    agg.add(T0, system({}), [app("down", { status: "offline", restartCount: 3, memoryLimitBytes: 0 }), app("gone", { status: "unknown" })]);
    agg.add(T0 + 15_000, system({}), null); // Docker unavailable
    const [rows] = agg.drain(T0 + 60_000);
    expect(rows.containers).toEqual([{ ts: T0, container: "down", cpu: null, mem: null, memLimit: null, running: false, restarts: 3 }]);
  });

  it("keeps at most a couple of finished minutes when nothing drains them", () => {
    const agg = new MinuteAggregator();
    for (let minute = 0; minute < 10; minute += 1) agg.add(T0 + minute * 60_000, system({ cpuPercent: minute }), []);
    const rows = agg.drain(T0 + 10 * 60_000);
    expect(rows.length).toBe(MAX_PENDING_MINUTES);
    expect(rows.at(-1)?.host?.cpu).toBe(9);
    agg.requeue([...rows, ...rows]);
    expect(agg.pendingCount).toBe(MAX_PENDING_MINUTES);
  });

  it("writes no host row for a minute with only an unrated host reading (the first one after start)", () => {
    const agg = new MinuteAggregator();
    agg.add(T0, null, [app("web", { cpuPercent: 2 })]);
    const [rows] = agg.drain(T0 + 60_000);
    expect(rows.host).toBeNull();
    expect(rows.containers).toHaveLength(1);
  });
});
