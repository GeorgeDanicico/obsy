import { describe, expect, it } from "vitest";
import type { ServicesConfig } from "../config/types";
import { resolveAlertsConfig } from "./config";
import { DEFAULT_RULE_IDS } from "./defaults";
import { expandRules, isMuted, muteCovers } from "./rules";
import { defaults, testConfig, T0 } from "./testing";

const targets = (config: ServicesConfig, alerts = defaults()) =>
  Object.fromEntries(expandRules(config, resolveAlertsConfig(alerts), "vps").map((rule) => [rule.id, rule.instances.map((instance) => instance.target)]));

describe("default rules expansion", () => {
  it("expands every default rule for the real config shape (expense-tracker web + worker + check, obsy)", () => {
    expect(targets(testConfig)).toEqual({
      "service-down": ["expense-tracker:expense-tracker-web", "expense-tracker:expense-tracker-worker", "obsy:obsy-obsy-1", "expense-tracker:home"],
      "slow-response": ["expense-tracker:home"],
      "restart-loop": ["expense-tracker:expense-tracker-web", "expense-tracker:expense-tracker-worker", "obsy:obsy-obsy-1"],
      "container-memory": ["expense-tracker:expense-tracker-web", "expense-tracker:expense-tracker-worker", "obsy:obsy-obsy-1"],
      "heartbeat-lost": ["expense-tracker:expense-tracker-worker"],
      "error-rate": ["expense-tracker", "obsy"],
      "tls-expiry": [],
      "host-memory": ["host"],
      "host-disk": ["host"],
      "host-disk-critical": ["host"],
      "host-cpu": ["host"],
      "docker-unreachable": ["host"],
    });
    expect(Object.keys(targets(testConfig))).toEqual(DEFAULT_RULE_IDS);
  });

  it("has the thresholds, durations and severities of the plan's table", () => {
    const rules = expandRules(testConfig, resolveAlertsConfig(defaults()), "vps");
    const summary = Object.fromEntries(
      rules.map((rule) => [rule.id, rule.instances.map((i) => `${i.metric} ${i.comparison} ${i.threshold} for ${i.for ?? "-"} ${i.severity}`)[0] ?? `${rule.metric}`]),
    );
    expect(summary).toMatchObject({
      "service-down": "container.running below 1 for 15s critical",
      "slow-response": "check.latency_ms above 2000 for 5m warning",
      "restart-loop": "container.restarts_10m above 2 for - critical",
      "container-memory": "container.memory.percent_of_limit above 90 for 5m warning",
      "heartbeat-lost": "service.heartbeat_age_s above 90 for - critical",
      "error-rate": "service.error_rate above 5 for 5m warning",
      "host-memory": "host.memory.percent above 90 for 5m critical",
      "host-disk": "host.disk.percent above 85 for - warning",
      "host-disk-critical": "host.disk.percent above 95 for - critical",
      "host-cpu": "host.cpu.percent above 90 for 10m warning",
      "docker-unreachable": "docker.available below 1 for 1m critical",
    });
    const down = rules.find((rule) => rule.id === "service-down")!.instances.find((i) => i.target === "expense-tracker:home")!;
    expect(`${down.metric} ${down.comparison} ${down.threshold} ${down.forMs}`).toBe("check.consecutive_failures above 1 0");
  });

  it("labels and links targets", () => {
    const rules = expandRules(testConfig, resolveAlertsConfig(defaults()), "vps");
    const down = rules.find((rule) => rule.id === "service-down")!.instances;
    expect(down.map((i) => i.targetLabel)).toEqual(["Expense Tracker", "Expense Tracker worker", "Obsy", "Expense Tracker · check home"]);
    expect(down[0].link).toBe("/services/expense-tracker");
    expect(rules.find((rule) => rule.id === "host-cpu")!.instances[0]).toMatchObject({ targetLabel: "Host (vps)", link: "/host" });
  });

  it("adds tls-expiry for https checks, skips error-rate for check-only services and avoids target clashes", () => {
    const config: ServicesConfig = {
      version: 2,
      services: [
        { id: "site", name: "Site", checks: [{ id: "home", type: "http", url: "https://example.com/" }, { id: "db", type: "tcp", host: "localhost", port: 5432 }] },
        { id: "clash", name: "Clash", containers: [{ name: "web", role: "web" }], checks: [{ id: "web", type: "http", url: "http://localhost/" }] },
      ],
    };
    const t = targets(config);
    expect(t["tls-expiry"]).toEqual(["site:home"]);
    expect(t["error-rate"]).toEqual(["clash"]);
    expect(t["slow-response"]).toEqual(["site:home", "site:db", "clash:check-web"]);
    expect(t["service-down"]).toEqual(["clash:web", "site:home", "site:db", "clash:check-web"]);
  });

  it("defaults: false disables every default rule (instances stay listed, disabled)", () => {
    const rules = expandRules(testConfig, resolveAlertsConfig(defaults({ defaults: false })), "vps");
    expect(rules.every((rule) => !rule.enabled && rule.instances.every((i) => !i.enabled))).toBe(true);
  });
});

describe("overrides", () => {
  it("change threshold, for, severity and enabled, rule-wide and per service (service wins)", () => {
    const alerts = defaults({
      overrides: [
        { rule: "container-memory", threshold: 80, for: "1m" },
        { rule: "container-memory", service: "obsy", threshold: 95, severity: "critical" },
        { rule: "error-rate", service: "obsy", enabled: false },
        { rule: "host-memory", threshold: 85, for: null },
      ],
    });
    const rules = expandRules(testConfig, resolveAlertsConfig(alerts), "vps");
    const memory = rules.find((rule) => rule.id === "container-memory")!;
    expect(memory.threshold).toBe(80);
    expect(memory.instances.map((i) => [i.target, i.threshold, i.for, i.severity])).toEqual([
      ["expense-tracker:expense-tracker-web", 80, "1m", "warning"],
      ["expense-tracker:expense-tracker-worker", 80, "1m", "warning"],
      ["obsy:obsy-obsy-1", 95, "1m", "critical"],
    ]);
    expect(rules.find((rule) => rule.id === "error-rate")!.instances.map((i) => [i.target, i.enabled])).toEqual([
      ["expense-tracker", true],
      ["obsy", false],
    ]);
    expect(rules.find((rule) => rule.id === "host-memory")!.instances[0]).toMatchObject({ threshold: 85, for: null, forMs: 0 });
  });

  it("can re-enable one service while defaults are off", () => {
    const rules = expandRules(testConfig, resolveAlertsConfig(defaults({ defaults: false, overrides: [{ rule: "service-down", service: "obsy", enabled: true }] })), "vps");
    const enabled = rules.flatMap((rule) => rule.instances.filter((i) => i.enabled).map((i) => i.key));
    expect(enabled).toEqual(["service-down obsy:obsy-obsy-1"]);
  });
});

describe("custom rules", () => {
  it("expand by the metric's scope, limited to the service when given", () => {
    const alerts = defaults({
      rules: [
        { id: "expense-p95", name: "Expense p95", service: "expense-tracker", metric: "service.p95_ms", above: 800, for: "10m", severity: "warning" },
        { id: "load", name: "Load", metric: "host.load1", above: 8, severity: "info" },
        { id: "cpu-all", name: "Container CPU", metric: "container.cpu.percent", above: 150, severity: "warning" },
      ],
    });
    const t = targets(testConfig, alerts);
    expect(t["expense-p95"]).toEqual(["expense-tracker"]);
    expect(t.load).toEqual(["host"]);
    expect(t["cpu-all"]).toHaveLength(3);
    const rule = expandRules(testConfig, resolveAlertsConfig(alerts), "vps").find((r) => r.id === "expense-p95")!;
    expect(rule).toMatchObject({ source: "custom", comparison: "above", threshold: 800, for: "10m", service: "expense-tracker" });
  });
});

describe("mutes", () => {
  const instance = { ruleId: "host-memory", serviceId: undefined };
  const service = { ruleId: "service-down", serviceId: "obsy" };
  it("match by rule and service and expire", () => {
    const until = new Date(T0 + 60_000).toISOString();
    expect(muteCovers({ rule: "host-memory", until }, instance, T0, undefined)).toBe(true);
    expect(muteCovers({ rule: "host-memory", until }, instance, T0 + 60_000, undefined)).toBe(false);
    expect(muteCovers({ rule: "host-cpu", until }, instance, T0, undefined)).toBe(false);
    expect(muteCovers({ service: "host", until }, instance, T0, undefined)).toBe(true);
    expect(muteCovers({ service: "obsy", until }, instance, T0, undefined)).toBe(false);
    expect(muteCovers({ service: "obsy", until }, service, T0, undefined)).toBe(true);
    expect(muteCovers({ until }, service, T0, undefined)).toBe(true);
  });

  it("until resolved: covers episodes started by createdAt (or everything without createdAt)", () => {
    const createdAt = new Date(T0).toISOString();
    expect(muteCovers({ rule: "host-memory", until: null }, instance, T0 + 1e9, undefined)).toBe(true);
    expect(muteCovers({ rule: "host-memory", until: null, createdAt }, instance, T0 + 1e9, T0 - 1)).toBe(true);
    expect(muteCovers({ rule: "host-memory", until: null, createdAt }, instance, T0 + 1e9, T0 + 1)).toBe(false);
    expect(muteCovers({ rule: "host-memory", until: null, createdAt }, instance, T0 + 1e9, undefined)).toBe(false);
  });

  it("services.json alerts.mute mutes the whole service", () => {
    const config: ServicesConfig = { version: 2, services: [{ ...testConfig.services[1], alerts: { mute: true } }] };
    expect(isMuted(service, [], config, T0, undefined)).toBe(true);
    expect(isMuted(instance, [], config, T0, undefined)).toBe(false);
  });
});
