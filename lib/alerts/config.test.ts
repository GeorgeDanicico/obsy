import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createConfigFile } from "../config/file-store";
import { defaultAlertsConfig, parseAlertsConfig, resolveAlertsConfig, validateAlertsConfig, type AlertsConfig } from "./config";

const planExample = {
  version: 2,
  defaults: true,
  channels: { telegram: { enabled: true, notifyResolved: true, quietHours: null } },
  overrides: [
    { rule: "host-memory", threshold: 85 },
    { rule: "slow-response", service: "expense-tracker", threshold: 1500, for: "10m" },
    { rule: "error-rate", service: "llm-wiki", enabled: false },
  ],
  rules: [{ id: "expense-p95", name: "Expense Tracker p95 slow", service: "expense-tracker", metric: "service.p95_ms", above: 800, for: "10m", severity: "warning" }],
};

function errorsFor(mutate: (config: any) => void): string[] {
  const config: any = structuredClone(planExample);
  mutate(config);
  const result = validateAlertsConfig(config);
  return result.ok ? [] : result.errors;
}

describe("validateAlertsConfig", () => {
  it("accepts the plan's example, the default and a minimal file, unchanged", () => {
    expect(validateAlertsConfig(planExample)).toEqual({ ok: true, value: planExample });
    expect(validateAlertsConfig(defaultAlertsConfig()).ok).toBe(true);
    expect(validateAlertsConfig({ version: 2 }).ok).toBe(true);
  });

  it("rejects thresholds the metric can never cross and reminder intervals that would spam", () => {
    expect(errorsFor((c) => (c.overrides[0].threshold = 900))).toEqual(["overrides[0].threshold: must be at most 100 for host.memory.percent"]);
    expect(errorsFor((c) => (c.overrides[0].threshold = -5))).toEqual(["overrides[0].threshold: must be 0 or more"]);
    expect(errorsFor((c) => (c.rules[0].above = -1))).toEqual(["rules[0].above: must be 0 or more"]);
    expect(errorsFor((c) => c.rules.push({ id: "ram", name: "RAM", metric: "host.memory.percent", above: 150, severity: "warning" }))).toEqual(["rules[1].above: must be at most 100 for host.memory.percent"]);
    expect(errorsFor((c) => c.overrides.push({ rule: "expense-p95", threshold: 5000 }))).toEqual([]);
    expect(errorsFor((c) => c.rules.push({ id: "cpu", name: "CPU", metric: "container.cpu.percent", above: 250, severity: "warning" }))).toEqual([]);
    expect(errorsFor((c) => (c.channels.telegram.repeat = "1s"))).toEqual([expect.stringMatching(/^channels\.telegram\.repeat: must be at least "5m"/)]);
    expect(errorsFor((c) => (c.channels.telegram.repeat = "5m"))).toEqual([]);
  });

  it("requires an object with version 2", () => {
    expect(validateAlertsConfig(null)).toEqual({ ok: false, errors: [expect.stringContaining("(root): must be an object")] });
    expect(errorsFor((c) => (c.version = 1))).toEqual(["version: must be 2"]);
  });

  it("rejects unknown keys at every level", () => {
    expect(errorsFor((c) => (c.extra = 1))).toEqual([expect.stringMatching(/^extra: unknown key/)]);
    expect(errorsFor((c) => (c.channels.slack = {}))).toEqual([expect.stringMatching(/^channels\.slack: unknown key/)]);
    expect(errorsFor((c) => (c.channels.telegram.token = "x"))).toEqual([expect.stringMatching(/^channels\.telegram\.token: unknown key/)]);
    expect(errorsFor((c) => (c.overrides[0].treshold = 1))).toEqual([expect.stringMatching(/^overrides\[0\]\.treshold: unknown key/)]);
    expect(errorsFor((c) => (c.rules[0].window = "5m"))).toEqual([expect.stringMatching(/^rules\[0\]\.window: unknown key/)]);
    expect(errorsFor((c) => (c.mutes = [{ until: null, reason: "x" }]))).toEqual([expect.stringMatching(/^mutes\[0\]\.reason: unknown key/)]);
  });

  it("checks channels", () => {
    expect(errorsFor((c) => (c.channels.telegram.enabled = "yes"))).toEqual(["channels.telegram.enabled: must be true or false"]);
    expect(errorsFor((c) => (c.channels.telegram.repeat = "6 hours"))).toEqual([expect.stringMatching(/^channels\.telegram\.repeat: must be a duration/)]);
    expect(errorsFor((c) => (c.channels.telegram.repeat = null))).toEqual([]);
    expect(errorsFor((c) => (c.channels.telegram.quietHours = { from: "23:00", to: "7:00" }))).toEqual(['channels.telegram.quietHours.to: must be a time such as "23:00"']);
    expect(errorsFor((c) => (c.channels.telegram.quietHours = { from: "23:00", to: "07:00" }))).toEqual([]);
  });

  it("checks overrides", () => {
    expect(errorsFor((c) => (c.overrides[0].rule = "host-ram"))).toEqual([expect.stringMatching(/^overrides\[0\]\.rule: must be a default rule/)]);
    expect(errorsFor((c) => c.overrides.push({ rule: "expense-p95", service: "expense-tracker", enabled: false }))).toEqual([]);
    expect(errorsFor((c) => (c.overrides[0].threshold = "85"))).toEqual(["overrides[0].threshold: must be a number"]);
    expect(errorsFor((c) => (c.overrides[1].for = "10 min"))).toEqual([expect.stringMatching(/^overrides\[1\]\.for: must be a duration/)]);
    expect(errorsFor((c) => (c.overrides[1].for = null))).toEqual([]);
    expect(errorsFor((c) => (c.overrides[1].severity = "high"))).toEqual(['overrides[1].severity: must be "info", "warning" or "critical"']);
    expect(errorsFor((c) => (c.overrides[1].service = "Expense"))).toEqual([expect.stringMatching(/^overrides\[1\]\.service: must be 1-63/)]);
    expect(errorsFor((c) => c.overrides.push({ rule: "service-down", threshold: 3 }))).toEqual([expect.stringMatching(/^overrides\[3\]\.threshold: "service-down" has no threshold/)]);
    expect(errorsFor((c) => (c.overrides = {}))).toEqual(["overrides: must be an array"]);
  });

  it("checks custom rules", () => {
    expect(errorsFor((c) => (c.rules[0].metric = "service.p99_ms"))).toEqual([expect.stringMatching(/^rules\[0\]\.metric: must be one of host\.cpu\.percent, /)]);
    expect(errorsFor((c) => (c.rules[0].below = 10))).toEqual(['rules[0]: needs exactly one of "above" or "below"']);
    expect(errorsFor((c) => delete c.rules[0].above)).toEqual(['rules[0]: needs exactly one of "above" or "below"']);
    expect(errorsFor((c) => (c.rules[0].id = "host-memory"))).toEqual([expect.stringMatching(/^rules\[0\]\.id: "host-memory" is the id of a default rule/)]);
    expect(errorsFor((c) => c.rules.push({ ...c.rules[0] }))).toEqual(['rules[1].id: "expense-p95" is already used by rules[0]']);
    expect(errorsFor((c) => (c.rules[0].name = " "))).toEqual(["rules[0].name: must be a non-empty string"]);
    expect(errorsFor((c) => (c.rules[0].severity = undefined))).toEqual(['rules[0].severity: must be "info", "warning" or "critical"']);
    expect(errorsFor((c) => (c.rules[0] = { id: "load", name: "Load", service: "x", metric: "host.load1", above: 4, severity: "info" }))).toEqual([
      'rules[0].service: host.load1 is a host metric; remove "service"',
    ]);
  });

  it("checks mutes", () => {
    expect(errorsFor((c) => (c.mutes = [{ rule: "host-memory" }]))).toEqual([expect.stringMatching(/^mutes\[0\]\.until: is required/)]);
    expect(errorsFor((c) => (c.mutes = [{ rule: "host-memory", until: "tomorrow" }]))).toEqual([expect.stringMatching(/^mutes\[0\]\.until: must be an ISO time/)]);
    expect(errorsFor((c) => (c.mutes = [{ service: "obsy", until: "2026-11-28T18:00:00Z" }, { until: null, createdAt: "2026-11-28T18:00:00.000Z" }]))).toEqual([]);
  });

  it("reports syntax errors with a position", () => {
    expect(parseAlertsConfig('{\n  "version": 2,\n}')).toEqual({ ok: false, errors: [expect.stringMatching(/^line 3, column 1: /)] });
  });
});

describe("resolveAlertsConfig", () => {
  it("fills in the defaults", () => {
    expect(resolveAlertsConfig({ version: 2 })).toEqual({
      version: 2,
      defaults: true,
      channels: { telegram: { enabled: true, notifyResolved: true, quietHours: null, repeat: "6h" } },
      overrides: [],
      rules: [],
      mutes: [],
    });
    expect(resolveAlertsConfig({ version: 2, defaults: false, channels: { telegram: { enabled: false, repeat: null } } })).toMatchObject({
      defaults: false,
      channels: { telegram: { enabled: false, notifyResolved: true, repeat: null } },
    });
  });
});

describe("alerts.json file", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("serves the default when missing and keeps the last valid config on a bad edit", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "obsy-alerts-"));
    dirs.push(dir);
    const { validateAlertsConfig: validate } = await import("./config");
    const file = createConfigFile<AlertsConfig>({ fileName: "alerts.json", validate, defaultValue: defaultAlertsConfig, dir, watch: false, log: () => {} });
    expect(await file.get()).toEqual(defaultAlertsConfig());
    writeFileSync(path.join(dir, "alerts.json"), JSON.stringify({ version: 2, overrides: [{ rule: "host-memory", threshold: 1 }] }));
    expect((await file.get()).overrides).toEqual([{ rule: "host-memory", threshold: 1 }]);
    writeFileSync(path.join(dir, "alerts.json"), JSON.stringify({ version: 2, overrides: [{ rule: "nope" }] }) + " ");
    expect((await file.get()).overrides).toEqual([{ rule: "host-memory", threshold: 1 }]);
    expect(file.status().lastError?.message).toMatch(/^alerts\.json: overrides\[0\]\.rule: must be a default rule/);
    file.close();
  });
});
