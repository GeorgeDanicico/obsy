import { afterEach, describe, expect, it } from "vitest";
import type { ServicesConfig } from "../config/types";
import { openStore } from "../store/store";
import type { Store } from "../store/types";
import { eventIdFor } from "./engine";
import { cycle, defaults, harness, testConfig, T0 } from "./testing";

const stores: Store[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});
function memoryStore() {
  const store = openStore(":memory:");
  stores.push(store);
  return store;
}
function setup(options: Parameters<typeof harness>[0] = {}) {
  const h = harness({ store: memoryStore(), ...options });
  return h;
}

const hot = { system: { memoryPercent: 95 } };
const cool = { system: { memoryPercent: 50 } };

describe("lifecycle", () => {
  it("OK → PENDING → FIRING after `for`, with an event row and one firing notification", async () => {
    const h = setup();
    h.run(0, hot);
    expect(h.state("host-memory", "host")).toMatchObject({ state: "pending", since: T0, value: 95 });
    expect(h.store.getAlertStates()).toEqual([{ ruleId: "host-memory", target: "host", state: "pending", since: T0, value: 95, lastNotifiedAt: null, ackedAt: null }]);
    h.runFor(19, hot); // 4m45s
    expect(h.state("host-memory", "host")!.state).toBe("pending");
    h.runFor(1, hot); // 5m
    expect(h.state("host-memory", "host")!.state).toBe("firing");
    h.runFor(4, hot);
    expect(await h.flush()).toEqual(["firing:host-memory@host"]);

    const [n] = h.notifier.all;
    expect(n).toMatchObject({
      kind: "firing",
      severity: "critical",
      ruleId: "host-memory",
      ruleName: "Host RAM",
      target: "host",
      targetLabel: "Host (vps)",
      value: 95,
      threshold: 90,
      unit: "%",
      comparison: "above",
      startedAt: T0,
      durationMs: 300_000,
      eventId: eventIdFor("host-memory", "host", T0),
      link: "/host",
      message: "Host RAM is 95.0 % used (above 90 %)",
    });
    const [event] = h.store.listAlertEvents();
    expect(event).toMatchObject({ id: n.eventId, ruleId: "host-memory", target: "host", severity: "critical", state: "firing", value: 95, threshold: 90, startedAt: T0, resolvedAt: null, source: "engine" });
    expect(event.message).toBe(n.message);
    expect(h.engine.activeAlerts()).toEqual([expect.objectContaining({ ruleId: "host-memory", state: "firing", eventId: n.eventId, muted: false })]);
  });

  it("PENDING that turns false goes back to OK silently", async () => {
    const h = setup();
    h.runFor(5, hot);
    h.run(15_000, cool);
    expect(h.state("host-memory", "host")!.state).toBe("ok");
    expect(h.store.getAlertStates()).toEqual([]);
    expect(h.store.listAlertEvents()).toEqual([]);
    expect(await h.flush()).toEqual([]);
  });

  it("resolves only after 2 false evaluations in a row, with the duration", async () => {
    const h = setup();
    h.run(0, hot);
    h.runFor(20, hot);
    h.run(15_000, cool);
    expect(h.state("host-memory", "host")!.state).toBe("firing");
    h.run(15_000, hot); // resets the count
    h.run(15_000, cool);
    expect(h.state("host-memory", "host")!.state).toBe("firing");
    h.run(15_000, cool);
    expect(h.state("host-memory", "host")!.state).toBe("ok");
    expect(await h.flush()).toEqual(["firing:host-memory@host", "resolved:host-memory@host"]);
    const resolved = h.notifier.all[1];
    expect(resolved).toMatchObject({ kind: "resolved", value: 50, startedAt: T0, durationMs: h.now - T0, eventId: eventIdFor("host-memory", "host", T0) });
    expect(h.store.listAlertEvents()[0]).toMatchObject({ state: "resolved", resolvedAt: h.now });
    expect(h.store.getAlertStates()).toEqual([]);
  });

  it("rules without `for` fire on the first true evaluation", async () => {
    const h = setup();
    h.run(0, { system: { diskUsedBytes: 90, diskTotalBytes: 100 } });
    expect(await h.flush()).toEqual(["firing:host-disk@host"]);
    h.run(15_000, { system: { diskUsedBytes: 97, diskTotalBytes: 100 } });
    expect(await h.flush()).toEqual(["firing:host-disk@host", "firing:host-disk-critical@host"]);
  });

  it("hysteresis: a firing alert stays firing while the value hovers just under the threshold", async () => {
    const h = setup({ config: defaults({ overrides: [{ rule: "host-memory", for: null }] }) });
    const values = [91, 89.5, 90.5, 89, 88.5, 91, 89, 88.1, 89.9];
    for (const memoryPercent of values) h.run(15_000, { system: { memoryPercent } });
    expect(h.state("host-memory", "host")!.state).toBe("firing");
    h.run(15_000, { system: { memoryPercent: 87.9 } });
    h.run(15_000, { system: { memoryPercent: 87 } });
    expect(h.state("host-memory", "host")!.state).toBe("ok");
    expect(await h.flush()).toEqual(["firing:host-memory@host", "resolved:host-memory@host"]);
  });

  it("a value flapping around the threshold needs 2 false evaluations in a row to resolve", async () => {
    const h = setup();
    h.run(0, { system: { diskUsedBytes: 86, diskTotalBytes: 100 } });
    for (let i = 0; i < 6; i += 1) h.run(15_000, { system: { diskUsedBytes: i % 2 ? 86 : 83, diskTotalBytes: 100 } });
    expect(h.state("host-disk", "host")!.state).toBe("firing");
    expect(await h.flush()).toEqual(["firing:host-disk@host"]);
  });
});

describe("missing data and Docker", () => {
  it("unknown values never change state", async () => {
    const h = setup({ config: defaults({ overrides: [{ rule: "host-memory", for: null }] }) });
    h.run(0, hot);
    expect(h.state("host-memory", "host")!.state).toBe("firing");
    for (let i = 0; i < 5; i += 1) h.run(15_000, { system: { memoryTotalBytes: 0, memoryPercent: 0 } });
    expect(h.state("host-memory", "host")).toMatchObject({ state: "firing", value: null });
    h.run(15_000, cool);
    h.run(15_000, { system: { memoryTotalBytes: 0 } }); // missing between two false: still counts as 2 in a row
    h.run(15_000, cool);
    expect(h.state("host-memory", "host")!.state).toBe("ok");
    expect(await h.flush()).toEqual(["firing:host-memory@host", "resolved:host-memory@host"]);
  });

  it("service down: a stopped container fires on the second cycle, a missing one counts as down", async () => {
    const h = setup();
    const stopped = { apps: { "expense-tracker-worker": { status: "offline" as const }, "obsy-obsy-1": { status: "unknown" as const, error: "Container not found" } } };
    h.run(0, stopped);
    expect(await h.flush()).toEqual([]);
    h.run(15_000, stopped);
    expect(await h.flush()).toEqual(["firing:service-down@expense-tracker:expense-tracker-worker", "firing:service-down@obsy:obsy-obsy-1"]);
    expect(h.notifier.all[0].message).toBe("Expense Tracker worker is not running");
    expect(h.notifier.batches).toHaveLength(1);
  });

  it("service down: a running container whose Docker healthcheck is unhealthy for two cycles is down; starting is not", async () => {
    const h = setup();
    h.runFor(4, { apps: { "obsy-obsy-1": { status: "degraded", health: "starting" } } });
    expect(h.state("service-down", "obsy:obsy-obsy-1")!.state).toBe("ok");
    const unhealthy = { apps: { "obsy-obsy-1": { status: "degraded" as const, health: "unhealthy" as const } } };
    h.run(15_000, unhealthy);
    expect(h.state("service-down", "obsy:obsy-obsy-1")!.state).toBe("pending");
    h.run(15_000, unhealthy);
    expect(await h.flush()).toEqual(["firing:service-down@obsy:obsy-obsy-1"]);
    expect(h.notifier.all[0].message).toBe("Obsy is unhealthy (Docker healthcheck failing)");
    h.runFor(2, { apps: { "obsy-obsy-1": { health: "healthy" } } });
    expect(await h.flush()).toEqual(["firing:service-down@obsy:obsy-obsy-1", "resolved:service-down@obsy:obsy-obsy-1"]);
  });

  it("one Service down per outage: an unhealthy container's failing checks do not alert separately", async () => {
    const h = setup();
    const failing = (n: number) => ({ checks: [{ serviceId: "expense-tracker", checkId: "home", at: h.now + 15_000, ok: false, latencyMs: null, statusCode: 503, error: "503", consecutiveFailures: n }] });
    for (let i = 1; i <= 4; i += 1) h.run(15_000, { apps: { "expense-tracker-web": { status: "degraded", health: "unhealthy" } }, ...failing(i) });
    expect(await h.flush()).toEqual(["firing:service-down@expense-tracker:expense-tracker-web"]);
  });

  it("when Docker is down only docker-unreachable fires; container alerts keep their state", async () => {
    const h = setup();
    h.runFor(2, { apps: { "obsy-obsy-1": { status: "offline" } } });
    expect(h.state("service-down", "obsy:obsy-obsy-1")!.state).toBe("firing");
    h.runFor(8, { dockerAvailable: false, serviceMetrics: { "expense-tracker": { heartbeatStale: true } } });
    expect(await h.flush()).toEqual(["firing:service-down@obsy:obsy-obsy-1", "firing:docker-unreachable@host"]);
    expect(h.state("service-down", "obsy:obsy-obsy-1")!.state).toBe("firing");
    expect(h.state("service-down", "expense-tracker:expense-tracker-web")!.state).toBe("ok");
    expect(h.state("heartbeat-lost", "expense-tracker:expense-tracker-worker")!.state).toBe("ok");
    expect(h.notifier.all[1].message).toBe("Obsy cannot talk to Docker");
    h.runFor(2);
    expect(await h.flush()).toEqual([
      "firing:service-down@obsy:obsy-obsy-1",
      "firing:docker-unreachable@host",
      "resolved:service-down@obsy:obsy-obsy-1",
      "resolved:docker-unreachable@host",
    ]);
  });

  it("reads check results from the feed when present", async () => {
    const h = setup();
    const feed = (latencyMs: number, consecutiveFailures = 0) => ({
      checks: [{ serviceId: "expense-tracker", checkId: "home", at: h.now + 15_000, ok: consecutiveFailures === 0, latencyMs, consecutiveFailures }],
    });
    h.run(15_000, feed(2500));
    expect(h.state("slow-response", "expense-tracker:home")).toMatchObject({ state: "pending", value: 2500 });
    for (let i = 0; i < 20; i += 1) h.run(15_000, feed(2500));
    h.run(15_000, { checks: [{ ...feed(0, 2).checks[0], latencyMs: null }] });
    expect(await h.flush()).toEqual(["firing:slow-response@expense-tracker:home", "firing:service-down@expense-tracker:home"]);
    // A timed-out run has no latency: the slow alert keeps its state.
    expect(h.state("slow-response", "expense-tracker:home")).toMatchObject({ state: "firing", value: null });
  });

  it("a run that failed only for exceeding maxResponseMs still feeds its latency to Slow responses", () => {
    const h = setup();
    h.run(15_000, { checks: [{ serviceId: "expense-tracker", checkId: "home", at: h.now + 15_000, ok: false, latencyMs: 3000, statusCode: 200, error: "slow: 3000 ms > 1000 ms", consecutiveFailures: 1 }] });
    expect(h.state("slow-response", "expense-tracker:home")).toMatchObject({ state: "pending", value: 3000 });
  });

  it("one Service down per outage: a stopped container's failing checks do not alert separately", async () => {
    const h = setup();
    const failing = (n: number) => ({ checks: [{ serviceId: "expense-tracker", checkId: "home", at: h.now + 15_000, ok: false, latencyMs: null, statusCode: null, error: "ECONNREFUSED", consecutiveFailures: n }] });
    const stopped = { "expense-tracker-web": { status: "offline" as const } };
    for (let i = 1; i <= 6; i += 1) h.run(15_000, { apps: stopped, ...failing(i) });
    expect(await h.flush()).toEqual(["firing:service-down@expense-tracker:expense-tracker-web"]);
    // The container is back but the app still fails: now the check speaks.
    h.runFor(2, failing(8));
    expect(await h.flush()).toEqual(["firing:service-down@expense-tracker:expense-tracker-web", "firing:service-down@expense-tracker:home", "resolved:service-down@expense-tracker:expense-tracker-web"]);
  });

  it("while Docker is unreachable, checks of container-backed services do not alert one by one; checks-only services still do", async () => {
    const config: ServicesConfig = { ...testConfig, services: [...testConfig.services, { id: "site", name: "Site", checks: [{ id: "home", type: "http", url: "https://site.example/" }] }] };
    const h = setup();
    const failing = (n: number) => ({
      config,
      dockerAvailable: false,
      checks: ["expense-tracker", "site"].map((serviceId) => ({ serviceId, checkId: "home", at: h.now + 15_000, ok: false, latencyMs: null, statusCode: null, error: "ECONNREFUSED", consecutiveFailures: n })),
    });
    for (let i = 1; i <= 6; i += 1) h.run(15_000, failing(i));
    expect(await h.flush()).toEqual(["firing:service-down@site:home", "firing:docker-unreachable@host"]);
  });

  it("error rate needs at least 20 requests in the window", async () => {
    const h = setup({ config: defaults({ overrides: [{ rule: "error-rate", for: null }] }) });
    h.run(15_000, { serviceMetrics: { obsy: { reqPerMin: 1, errorRate: 0.5 } } }); // 15 requests
    expect(h.state("error-rate", "obsy")).toMatchObject({ state: "ok", value: 50 });
    h.run(15_000, { serviceMetrics: { obsy: { reqPerMin: 2, errorRate: 0.06 } } }); // 30 requests, 6 %
    expect(h.state("error-rate", "obsy")!.state).toBe("firing");
    expect(await h.flush()).toEqual(["firing:error-rate@obsy"]);
  });

  it("heartbeat age grows between log reads; stale log metrics count as missing", async () => {
    const h = setup();
    const at = T0 + 15_000;
    h.run(15_000, { serviceMetrics: { "expense-tracker": { heartbeatAgeS: 80, at } } });
    expect(h.state("heartbeat-lost", "expense-tracker:expense-tracker-worker")).toMatchObject({ state: "ok", value: 80 });
    h.run(15_000, { serviceMetrics: { "expense-tracker": { heartbeatAgeS: 80, at } } });
    expect(h.state("heartbeat-lost", "expense-tracker:expense-tracker-worker")).toMatchObject({ state: "firing", value: 95 });
    h.run(10 * 60_000, { serviceMetrics: { "expense-tracker": { heartbeatAgeS: 80, at } } });
    expect(h.state("heartbeat-lost", "expense-tracker:expense-tracker-worker")).toMatchObject({ state: "firing", value: null });
  });

  it("restart loop counts restarts within 10 minutes", async () => {
    const h = setup();
    const restarts = (n: number) => ({ apps: { "obsy-obsy-1": { restartCount: n } } });
    h.run(0, restarts(5));
    h.run(60_000, restarts(6));
    h.run(60_000, restarts(7));
    expect(h.state("restart-loop", "obsy:obsy-obsy-1")).toMatchObject({ state: "ok", value: 2 });
    h.run(60_000, restarts(8));
    expect(h.state("restart-loop", "obsy:obsy-obsy-1")).toMatchObject({ state: "firing", value: 3 });
    h.run(11 * 60_000, restarts(8));
    h.run(15_000, restarts(8));
    expect(h.state("restart-loop", "obsy:obsy-obsy-1")).toMatchObject({ state: "ok", value: 0 });
  });

  it("container memory uses the limit and ignores containers without one", () => {
    const h = setup({ config: defaults({ overrides: [{ rule: "container-memory", for: null }] }) });
    h.run(0, { apps: { "obsy-obsy-1": { memoryBytes: 950, memoryLimitBytes: 1000 }, "expense-tracker-web": { memoryBytes: 3990, memoryLimitBytes: 4000 } } });
    expect(h.state("container-memory", "obsy:obsy-obsy-1")).toMatchObject({ state: "firing", value: 95 });
    expect(h.state("container-memory", "expense-tracker:expense-tracker-web")).toMatchObject({ state: "ok", value: null });
  });
});

describe("config changes", () => {
  const withoutObsy: ServicesConfig = { version: 2, services: [testConfig.services[0]] };

  it("a removed target resolves quietly and its state is deleted", async () => {
    const h = setup();
    h.runFor(2, { apps: { "obsy-obsy-1": { status: "offline" } } });
    expect(await h.flush()).toEqual(["firing:service-down@obsy:obsy-obsy-1"]);
    h.run(15_000, { config: withoutObsy });
    expect(await h.flush()).toEqual(["firing:service-down@obsy:obsy-obsy-1"]);
    expect(h.store.getAlertStates()).toEqual([]);
    expect(h.store.listAlertEvents()[0]).toMatchObject({ state: "resolved", resolvedAt: h.now });
    expect(h.engine.activeAlerts()).toEqual([]);
  });

  it("disabling a rule (override or defaults: false) resolves its alerts quietly", async () => {
    const h = setup({ config: defaults({ overrides: [{ rule: "host-memory", for: null }] }) });
    h.run(0, hot);
    h.setConfig(defaults({ overrides: [{ rule: "host-memory", enabled: false }] }));
    h.run(15_000, hot);
    expect(h.state("host-memory", "host")).toMatchObject({ state: "ok", enabled: false, value: 95 });
    h.setConfig(defaults({ defaults: false }));
    h.runFor(5, { system: { diskUsedBytes: 99, diskTotalBytes: 100 } });
    expect(await h.flush()).toEqual(["firing:host-memory@host"]);
    expect(h.engine.status()).toMatchObject({ firing: 0, pending: 0, enabledInstances: 0 });
  });

  it("per-service overrides of threshold and for", async () => {
    const h = setup({ config: defaults({ overrides: [{ rule: "container-memory", service: "obsy", threshold: 50, for: "30s" }] }) });
    const apps = { apps: { "obsy-obsy-1": { memoryBytes: 600 }, "expense-tracker-web": { memoryBytes: 600 } } };
    h.runFor(3, apps);
    expect(await h.flush()).toEqual(["firing:container-memory@obsy:obsy-obsy-1"]);
    expect(h.notifier.all[0]).toMatchObject({ threshold: 50, value: 60 });
  });

  it("custom rules fire like default ones", async () => {
    const h = setup({ config: defaults({ rules: [{ id: "expense-p95", name: "Expense p95 slow", service: "expense-tracker", metric: "service.p95_ms", above: 800, for: "1m", severity: "warning" }] }) });
    h.runFor(5, { serviceMetrics: { "expense-tracker": { p95Ms: 900 }, obsy: { p95Ms: 5000 } } });
    expect(await h.flush()).toEqual(["firing:expense-p95@expense-tracker"]);
    expect(h.notifier.all[0]).toMatchObject({ ruleName: "Expense p95 slow", message: "Expense Tracker: p95 response time is 900 ms (above 800 ms)", serviceId: "expense-tracker", link: "/services/expense-tracker" });
  });
});

describe("mutes and reminders", () => {
  it("muted instances change state and record events but send nothing", async () => {
    const until = new Date(T0 + 3_600_000).toISOString();
    const h = setup({ config: defaults({ overrides: [{ rule: "host-memory", for: null }], mutes: [{ rule: "host-memory", until }] }) });
    h.run(0, hot);
    expect(h.state("host-memory", "host")).toMatchObject({ state: "firing", muted: true });
    expect(h.store.listAlertEvents()).toHaveLength(1);
    h.runFor(2, cool);
    expect(h.state("host-memory", "host")!.state).toBe("ok");
    expect(h.store.listAlertEvents()[0].state).toBe("resolved");
    expect(await h.flush()).toEqual([]);
  });

  it("an alert that fired while muted is announced once the mute is over", async () => {
    const until = new Date(T0 + 3_600_000).toISOString();
    const h = setup({ config: defaults({ overrides: [{ rule: "host-cpu", for: null }], mutes: [{ rule: "host-cpu", until }] }) });
    const cpu = { system: { cpuPercent: 99 } };
    h.run(0, cpu);
    h.runFor(4, cpu);
    expect(await h.flush()).toEqual([]);
    h.run(3_600_000, cpu);
    h.runFor(4, cpu);
    expect(await h.flush()).toEqual(["firing:host-cpu@host"]);
    expect(h.notifier.all[0].startedAt).toBe(T0);
    h.runFor(2, { system: { cpuPercent: 10 } });
    expect(await h.flush()).toEqual(["firing:host-cpu@host", "resolved:host-cpu@host"]);
  });

  it("expired mutes are ignored", async () => {
    const h = setup({ config: defaults({ overrides: [{ rule: "host-memory", for: null }], mutes: [{ service: "host", until: new Date(T0 - 1).toISOString() }] }) });
    h.run(0, hot);
    expect(await h.flush()).toEqual(["firing:host-memory@host"]);
  });

  it("a mute added while firing suppresses the resolved message", async () => {
    const h = setup({ config: defaults({ overrides: [{ rule: "host-memory", for: null }] }) });
    h.run(0, hot);
    h.setConfig(defaults({ overrides: [{ rule: "host-memory", for: null }], mutes: [{ rule: "host-memory", until: null, createdAt: new Date(T0 + 1).toISOString() }] }));
    h.runFor(2, cool);
    expect(await h.flush()).toEqual(["firing:host-memory@host"]);
    // "Until resolved": the next episode is not muted.
    h.run(15_000, hot);
    expect(await h.flush()).toEqual(["firing:host-memory@host", "firing:host-memory@host"]);
  });

  it("critical alerts remind every 6 h; warnings don't; repeat null disables; reminders survive notifyResolved false", async () => {
    const h = setup({ config: defaults({ overrides: [{ rule: "host-memory", for: null }, { rule: "host-cpu", for: null }] }) });
    const both = { system: { memoryPercent: 95, cpuPercent: 99 } };
    h.run(0, both);
    h.run(6 * 3_600_000 - 1, both);
    expect(await h.flush()).toEqual(["firing:host-memory@host", "firing:host-cpu@host"]);
    h.run(1, both);
    expect(await h.flush()).toEqual(["firing:host-memory@host", "firing:host-cpu@host", "reminder:host-memory@host"]);
    expect(h.notifier.all[2].durationMs).toBe(6 * 3_600_000);
    expect(h.store.getAlertStates().find((s) => s.ruleId === "host-memory")!.lastNotifiedAt).toBe(h.now);

    h.setConfig(defaults({ overrides: [{ rule: "host-memory", for: null }, { rule: "host-cpu", for: null }], channels: { telegram: { enabled: true, repeat: null, notifyResolved: false } } }));
    h.run(7 * 3_600_000, both);
    h.runFor(2, cool);
    expect(await h.flush()).toHaveLength(3);
  });

  it("a custom repeat interval is used", async () => {
    const h = setup({ config: defaults({ overrides: [{ rule: "host-memory", for: null }], channels: { telegram: { enabled: true, repeat: "1h" } } }) });
    h.run(0, hot);
    h.run(3_600_000, hot);
    h.run(1_800_000, hot);
    h.run(1_800_000, hot);
    expect(await h.flush()).toEqual(["firing:host-memory@host", "reminder:host-memory@host", "reminder:host-memory@host"]);
  });
});

describe("persistence", () => {
  it("a new engine with the same store neither re-sends nor forgets a firing alert", async () => {
    const store = memoryStore();
    const first = harness({ store });
    first.run(0, hot);
    first.runFor(20, hot);
    expect(await first.flush()).toEqual(["firing:host-memory@host"]);

    const second = harness({ store });
    second.engine.load();
    expect(second.engine.activeAlerts()).toEqual([expect.objectContaining({ ruleId: "host-memory", state: "firing", startedAt: T0, eventId: eventIdFor("host-memory", "host", T0) })]);
    second.runFor(3, hot);
    expect(await second.flush()).toEqual([]);
    second.runFor(2, cool);
    expect(await second.flush()).toEqual(["resolved:host-memory@host"]);
    expect(second.notifier.all[0].eventId).toBe(first.notifier.all[0].eventId);
    expect(store.listAlertEvents()).toEqual([expect.objectContaining({ state: "resolved" })]);
  });

  it("keeps a PENDING state across a restart, but its `for` starts again (one sample after a restart proves nothing)", async () => {
    const store = memoryStore();
    const first = harness({ store });
    first.run(0, hot);
    const second = harness({ store });
    second.engine.load();
    expect(second.engine.activeAlerts()).toEqual([expect.objectContaining({ ruleId: "host-memory", state: "pending", startedAt: T0 })]);
    second.run(60 * 60_000, hot);
    expect(second.state("host-memory", "host")).toMatchObject({ state: "pending", since: T0 + 60 * 60_000 });
    second.runFor(20, hot);
    expect(second.state("host-memory", "host")!.state).toBe("firing");
    expect(await second.flush()).toEqual(["firing:host-memory@host"]);
  });

  it("a gap in the data or a clock jump restarts a PENDING `for`", async () => {
    const h = setup();
    h.run(0, hot);
    h.runFor(4, hot);
    h.run(3 * 60_000, hot); // e.g. the collector stalled for 3 minutes
    h.runFor(19, hot);
    expect(h.state("host-memory", "host")!.state).toBe("pending");
    h.runFor(1, hot);
    expect(h.state("host-memory", "host")!.state).toBe("firing");

    const back = setup();
    back.run(0, hot);
    back.run(-3_600_000, hot); // the clock went back an hour
    back.runFor(20, hot);
    expect(back.state("host-memory", "host")!.state).toBe("firing");
  });

  it("works in memory while the store cannot be opened, and catches up when it opens", async () => {
    const store = memoryStore();
    let fail = true;
    const h = harness({
      openStore: () => {
        if (fail) throw new Error("disk full");
        return store;
      },
      config: defaults({ overrides: [{ rule: "host-memory", for: null }] }),
    });
    h.run(0, hot);
    expect(h.engine.status().store).toEqual({ open: false, error: "disk full" });
    expect(await h.flush()).toEqual(["firing:host-memory@host"]);
    fail = false;
    h.run(5 * 60_000, hot);
    expect(h.engine.status().store.open).toBe(true);
    expect(store.getAlertStates()).toEqual([expect.objectContaining({ ruleId: "host-memory", state: "firing" })]);
  });

  it("ruleInstances reports effective settings, state and values", () => {
    const h = setup({ config: defaults({ overrides: [{ rule: "host-memory", threshold: 80 }] }) });
    h.run(0, { system: { memoryPercent: 85 } });
    const rule = h.engine.ruleInstances().find((r) => r.id === "host-memory")!;
    expect(rule).toMatchObject({ name: "Host RAM", source: "default", scope: "host", unit: "%", threshold: 80, for: "5m", enabled: true, thresholdEditable: true });
    expect(rule.instances).toEqual([expect.objectContaining({ target: "host", state: "pending", value: 85, threshold: 80, forMs: 300_000, muted: false, enabled: true })]);
    expect(h.engine.status()).toMatchObject({ evaluations: 1, pending: 1, firing: 0, instances: 19, dockerAvailable: true, notifiers: ["recording"] });
  });
});

describe("performance", () => {
  it("evaluates 3 services in well under 5 ms per cycle", () => {
    const config: ServicesConfig = {
      version: 2,
      services: [...testConfig.services, { id: "third", name: "Third", containers: [{ name: "third-web", role: "web" }], checks: [{ id: "home", type: "http", url: "https://third.example/" }] }],
    };
    const h = setup();
    const events = Array.from({ length: 200 }, (_, i) => cycle({ config, at: T0 + i * 15_000, serviceMetrics: { obsy: { reqPerMin: 3, errorRate: 0.01, p95Ms: 120 } } }));
    const alerts = defaults();
    h.engine.evaluate(events[0], alerts);
    const start = performance.now();
    for (const event of events.slice(1)) h.engine.evaluate(event, alerts);
    const perCycle = (performance.now() - start) / (events.length - 1);
    expect(perCycle).toBeLessThan(5);
  });
});

describe("acknowledgement", () => {
  const critical = defaults({ overrides: [{ rule: "host-memory", for: null }], channels: { telegram: { enabled: true, repeat: "1h", notifyResolved: true } } });

  it("an acked critical alert gets no reminder while an unacked one does", async () => {
    const acked = setup({ config: critical });
    acked.run(0, hot);
    const eventId = acked.engine.activeAlerts()[0].eventId!;
    acked.run(60_000, hot);
    const result = acked.engine.ack(eventId, { by: "@george", source: "telegram" });
    expect(result).toMatchObject({ ok: true, changed: true, event: { id: eventId, ackedBy: "@george", ackSource: "telegram", ackedAt: acked.now } });
    expect(acked.engine.activeAlerts()[0]).toMatchObject({ ackedAt: acked.now, ackedBy: "@george" });
    expect(acked.store.getAlertStates()[0].ackedAt).toBe(acked.now);
    acked.run(3_600_000, hot);
    acked.run(3_600_000, hot);
    expect(await acked.flush()).toEqual(["firing:host-memory@host"]);

    const unacked = setup({ config: critical });
    unacked.run(0, hot);
    unacked.run(3_600_000, hot);
    expect(await unacked.flush()).toEqual(["firing:host-memory@host", "reminder:host-memory@host"]);
    expect(unacked.engine.activeAlerts()[0]).toMatchObject({ ackedAt: null, ackedBy: null });
  });

  it("an acked alert still resolves and sends its resolved message; the next firing is a new, unacked event", async () => {
    const h = setup({ config: critical });
    h.run(0, hot);
    const eventId = h.engine.activeAlerts()[0].eventId!;
    h.engine.ack(eventId, { by: "web", source: "web" });
    h.runFor(2, cool);
    expect(await h.flush()).toEqual(["firing:host-memory@host", "resolved:host-memory@host"]);
    expect(h.store.getAlertEvent(eventId)).toMatchObject({ state: "resolved", ackedBy: "web", ackSource: "web" });
    expect(h.engine.activeAlerts()).toEqual([]);

    h.run(15_000, hot);
    const [next] = h.engine.activeAlerts();
    expect(next.eventId).not.toBe(eventId);
    expect(next).toMatchObject({ state: "firing", ackedAt: null });
    expect(h.store.getAlertStates()[0].ackedAt).toBeNull();
    h.run(3_600_000, hot);
    expect(await h.flush()).toEqual(["firing:host-memory@host", "resolved:host-memory@host", "firing:host-memory@host", "reminder:host-memory@host"]);
  });

  it("the ack survives an engine reload from the store", async () => {
    const store = memoryStore();
    const first = harness({ store, config: critical });
    first.run(0, hot);
    const eventId = first.engine.activeAlerts()[0].eventId!;
    first.engine.ack(eventId, { by: "@george", source: "telegram" });
    const ackedAt = first.now;

    const second = harness({ store, config: critical });
    second.engine.load();
    expect(second.engine.activeAlerts()[0]).toMatchObject({ eventId, ackedAt, ackedBy: "@george" });
    second.run(2 * 3_600_000, hot);
    expect(await second.flush()).toEqual([]);
    // Later state writes keep the ack.
    expect(store.getAlertStates()[0].ackedAt).toBe(ackedAt);
  });

  it("is idempotent: the first ack wins and onAck fires once", () => {
    const h = setup({ config: critical });
    h.run(0, hot);
    const eventId = h.engine.activeAlerts()[0].eventId!;
    const seen: string[] = [];
    const off = h.engine.onAck((event) => seen.push(`${event.id}:${event.ackedBy}:${event.ackSource}`));
    const first = h.engine.ack(eventId, { by: "@george", source: "telegram" });
    h.run(15_000, hot);
    const second = h.engine.ack(eventId, { by: "admin", source: "web" });
    expect(first).toMatchObject({ ok: true, changed: true });
    expect(second).toMatchObject({ ok: true, changed: false, event: { ackedBy: "@george", ackSource: "telegram", ackedAt: T0 } });
    expect(seen).toEqual([`${eventId}:@george:telegram`]);
    expect(h.engine.activeAlerts()[0]).toMatchObject({ ackedAt: T0, ackedBy: "@george" });
    off();
  });

  it("a throwing listener does not break the ack; unsubscribed listeners are not called", () => {
    const h = setup({ config: critical });
    h.run(0, hot);
    const eventId = h.engine.activeAlerts()[0].eventId!;
    const calls: string[] = [];
    h.engine.onAck(() => {
      throw new Error("boom");
    });
    const off = h.engine.onAck(() => calls.push("off"));
    off();
    h.engine.onAck(() => calls.push("on"));
    expect(h.engine.ack(eventId, { by: "web", source: "web" })).toMatchObject({ ok: true, changed: true });
    expect(calls).toEqual(["on"]);
    expect(h.logs.some((l) => l.includes("boom"))).toBe(true);
  });

  it("acking a resolved event is allowed (for the record); unknown ids and a missing store are errors", async () => {
    const h = setup({ config: critical });
    h.run(0, hot);
    const eventId = h.engine.activeAlerts()[0].eventId!;
    h.runFor(2, cool);
    expect(h.engine.ack(eventId, { by: "web", source: "web" })).toMatchObject({ ok: true, changed: true, event: { state: "resolved", ackedBy: "web" } });
    expect(h.engine.ack("nope", { by: "web", source: "web" })).toEqual({ ok: false, error: "not-found" });

    const closed = harness({
      openStore: () => {
        throw new Error("disk full");
      },
    });
    expect(closed.engine.ack(eventId, { by: "web", source: "web" })).toEqual({ ok: false, error: "store-unavailable" });
  });

  it("an alert acked while muted is not announced when the mute ends", async () => {
    const until = new Date(T0 + 3_600_000).toISOString();
    const h = setup({ config: defaults({ overrides: [{ rule: "host-cpu", for: null }], mutes: [{ rule: "host-cpu", until }] }) });
    const cpu = { system: { cpuPercent: 99 } };
    h.run(0, cpu);
    h.engine.ack(h.engine.activeAlerts()[0].eventId!, { by: "web", source: "web" });
    h.run(3_600_000, cpu);
    h.runFor(2, { system: { cpuPercent: 10 } });
    expect(await h.flush()).toEqual([]);
  });

  it("acking a test event does not touch a real alert, in memory or in alert_state (same rule, target and start time)", async () => {
    const store = memoryStore();
    const h = harness({ store, config: critical });
    h.run(0, hot);
    const test = await h.engine.test({ ruleId: "host-memory" });
    expect(test.ok).toBe(true);
    if (!test.ok) return;
    // Same clock: the test event starts in the same millisecond as the real incident.
    expect(store.getAlertEvent(test.eventId)!.startedAt).toBe(h.engine.activeAlerts()[0].startedAt);
    expect(h.engine.ack(test.eventId, { by: "web", source: "web" })).toMatchObject({ ok: true, changed: true });
    expect(h.engine.activeAlerts()[0].ackedAt).toBeNull();
    expect(store.getAlertStates()[0].ackedAt).toBeNull();

    const reloaded = harness({ store, config: critical });
    reloaded.engine.load();
    expect(reloaded.engine.activeAlerts()[0]).toMatchObject({ state: "firing", ackedAt: null, ackedBy: null });

    h.run(3_600_000, hot);
    expect((await h.flush()).filter((k) => k.startsWith("reminder"))).toEqual(["reminder:host-memory@host"]);
  });
});

describe("test alerts", () => {
  it("the synthetic test is delivered straight away, stored as a test event, and reports per-notifier results", async () => {
    const h = setup();
    const result = await h.engine.test();
    expect(result).toMatchObject({ ok: true, kind: "firing", stored: true, results: [{ notifier: "recording", ok: true }] });
    if (!result.ok) throw new Error("expected ok");
    expect(result.eventId).toMatch(/^test-[0-9a-f]{12}$/);
    expect(h.notifier.all[0]).toMatchObject({ test: true, kind: "firing", ruleId: "test", severity: "critical", eventId: result.eventId, unit: "%" });
    expect(h.store.getAlertEvent(result.eventId)).toMatchObject({ test: true, source: "test", state: "firing", ruleId: "test", target: "host" });
    // Not in the real history filter.
    expect(h.store.listAlertEvents({ test: false })).toEqual([]);
    h.notifier.failuresLeft = 1;
    expect(await h.engine.test({ kind: "firing" })).toMatchObject({ ok: true, results: [{ notifier: "recording", ok: false, error: "send failed" }] });
  });

  it("a rule-based test uses the rule's name, target label, metric, unit and threshold, with a value past the threshold", async () => {
    const h = setup();
    h.run(0, cool);
    const result = await h.engine.test({ ruleId: "host-memory" });
    expect(result.ok).toBe(true);
    const [n] = h.notifier.all;
    expect(n).toMatchObject({ test: true, kind: "firing", ruleId: "host-memory", ruleName: "Host RAM", target: "host", targetLabel: "Host (vps)", metric: "host.memory.percent", unit: "%", threshold: 90, comparison: "above", severity: "critical", link: "/host" });
    expect(n.value).toBeGreaterThan(90);
    expect(n.message).toMatch(/^Host RAM is .* % used \(above 90 %\)$/);

    // A non-host target: label and link come from the instance.
    const slow = await h.engine.test({ ruleId: "slow-response" });
    expect(slow.ok).toBe(true);
    const slowN = h.notifier.all[1];
    const instance = h.engine.ruleInstances().find((r) => r.id === "slow-response")!.instances[0];
    expect(slowN).toMatchObject({ ruleId: "slow-response", ruleName: "Slow responses", target: instance.target, targetLabel: instance.targetLabel, serviceId: "expense-tracker", unit: "ms", threshold: 2000, link: "/services/expense-tracker" });
    expect(slowN.value).toBe(2100);

    // A 0/1 rule: the failing value; an explicit target.
    const down = h.engine.ruleInstances().find((r) => r.id === "service-down")!.instances.find((i) => i.metric === "container.up")!;
    const svc = await h.engine.test({ ruleId: "service-down", target: down.target });
    expect(svc.ok).toBe(true);
    expect(h.notifier.all[2]).toMatchObject({ target: down.target, value: 0, threshold: 1, comparison: "below" });
    // Test events never become tracked alerts.
    expect(h.engine.activeAlerts()).toEqual([]);
    expect(h.store.getAlertStates()).toEqual([]);

    // A custom "below" rule: a value under the threshold.
    h.setConfig(defaults({ rules: [{ id: "low-load", name: "Low load", metric: "host.load1", below: 3, severity: "info" }] }));
    h.run(15_000, cool);
    expect(await h.engine.test({ ruleId: "low-load" })).toMatchObject({ ok: true });
    expect(h.notifier.all[3]).toMatchObject({ ruleName: "Low load", comparison: "below", threshold: 3, value: 2, severity: "info" });
    // A rule without targets (no https checks here).
    expect(await h.engine.test({ ruleId: "tls-expiry" })).toMatchObject({ ok: false, error: "unknown-target", message: expect.stringContaining("no targets") });
  });

  it("severity overrides the rule's", async () => {
    const h = setup();
    h.run(0, cool);
    const result = await h.engine.test({ ruleId: "host-memory", severity: "info" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(h.notifier.all[0].severity).toBe("info");
    expect(h.store.getAlertEvent(result.eventId)!.severity).toBe("info");
    await h.engine.test({ severity: "warning" });
    expect(h.notifier.all[1]).toMatchObject({ ruleId: "test", severity: "warning" });
  });

  it("an AI test looks like an AI event", async () => {
    const h = setup();
    h.run(0, cool);
    const result = await h.engine.test({ source: "ai", severity: "critical" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(h.notifier.all[0]).toMatchObject({ test: true, kind: "firing", source: "ai", ruleId: "ai", metric: "ai", severity: "critical", target: "host", targetLabel: "Host", eventId: result.eventId });
    expect(h.store.getAlertEvent(result.eventId)).toMatchObject({ test: true, source: "ai", ruleId: "ai", threshold: null, message: "Test AI event\nThis is a test AI event from Obsy" });

    const onService = await h.engine.test({ source: "ai", target: "obsy" });
    expect(onService.ok).toBe(true);
    expect(h.notifier.all[1]).toMatchObject({ target: "obsy", serviceId: "obsy", link: "/services/obsy", severity: "warning" });

    const resolved = await h.engine.test({ kind: "resolved", eventId: result.eventId });
    expect(resolved).toMatchObject({ ok: true, kind: "resolved" });
    expect(h.notifier.all[2]).toMatchObject({ kind: "resolved", test: true, source: "ai", ruleName: "Test AI event", message: "Resolved: Test AI event" });
  });

  it("resolves a test event, and rejects real, unknown, already resolved or missing ids", async () => {
    const h = setup({ config: defaults({ overrides: [{ rule: "host-memory", for: null }] }) });
    h.run(0, cool);
    const fired = await h.engine.test({ ruleId: "host-memory" });
    if (!fired.ok) throw new Error("expected ok");
    h.run(60_000, cool);
    const resolved = await h.engine.test({ kind: "resolved", eventId: fired.eventId });
    expect(resolved).toMatchObject({ ok: true, kind: "resolved", eventId: fired.eventId, stored: true, results: [{ notifier: "recording", ok: true }] });
    expect(h.notifier.all[1]).toMatchObject({ kind: "resolved", test: true, ruleId: "host-memory", ruleName: "Host RAM", eventId: fired.eventId, durationMs: 60_000 });
    expect(h.store.getAlertEvent(fired.eventId)).toMatchObject({ state: "resolved", resolvedAt: h.now });

    expect(await h.engine.test({ kind: "resolved", eventId: fired.eventId })).toMatchObject({ ok: false, error: "already-resolved" });
    expect(await h.engine.test({ kind: "resolved", eventId: "test-000000000000" })).toMatchObject({ ok: false, error: "event-not-found" });
    expect(await h.engine.test({ kind: "resolved" })).toMatchObject({ ok: false, error: "invalid-request" });

    h.run(15_000, hot);
    const real = h.engine.activeAlerts()[0].eventId!;
    expect(await h.engine.test({ kind: "resolved", eventId: real })).toMatchObject({ ok: false, error: "not-a-test-event" });
    expect(h.store.getAlertEvent(real)!.state).toBe("firing");
    expect(h.engine.activeAlerts()).toEqual([expect.objectContaining({ eventId: real, state: "firing" })]);
  });

  it("a synthetic test resolves with the synthetic resolved message", async () => {
    const h = setup();
    const fired = await h.engine.test();
    if (!fired.ok) throw new Error("expected ok");
    await h.engine.test({ kind: "resolved", eventId: fired.eventId });
    expect(h.notifier.all[1]).toMatchObject({ kind: "resolved", ruleId: "test", message: "Resolved: test notification from Obsy" });
  });

  it("unknown rules and targets, and bad input, are error results (not throws)", async () => {
    const h = setup();
    expect(await h.engine.test({ ruleId: "host-memory" })).toMatchObject({ ok: false, error: "rules-not-loaded" });
    h.run(0, cool);
    expect(await h.engine.test({ ruleId: "nope" })).toMatchObject({ ok: false, error: "unknown-rule", message: expect.stringContaining("nope") });
    expect(await h.engine.test({ ruleId: "host-memory", target: "obsy" })).toMatchObject({ ok: false, error: "unknown-target" });
    expect(await h.engine.test({ source: "ai", target: "nope" })).toMatchObject({ ok: false, error: "unknown-target" });
    expect(await h.engine.test({ source: "ai", ruleId: "host-memory" })).toMatchObject({ ok: false, error: "invalid-request" });
    expect(await h.engine.test({ severity: "loud" as never })).toMatchObject({ ok: false, error: "invalid-request" });
    expect(await h.engine.test({ kind: "reminder" as never })).toMatchObject({ ok: false, error: "invalid-request" });
    expect(h.notifier.all).toEqual([]);
    expect(h.store.listAlertEvents()).toEqual([]);
  });

  it("is still delivered when the store is unavailable (stored: false); resolving then needs the store", async () => {
    const h = harness({
      openStore: () => {
        throw new Error("disk full");
      },
    });
    const result = await h.engine.test();
    expect(result).toMatchObject({ ok: true, stored: false, results: [{ notifier: "recording", ok: true }] });
    if (!result.ok) return;
    expect(result.eventId).toMatch(/^test-/);
    expect(await h.engine.test({ kind: "resolved", eventId: result.eventId })).toMatchObject({ ok: false, error: "store-unavailable" });
  });
});
