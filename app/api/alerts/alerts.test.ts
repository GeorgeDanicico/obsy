import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cycle, T0, testConfig } from "@/lib/alerts/testing";
import { getAlertEngine } from "@/lib/alerts/runtime";
import { alertsConfigFile, defaultAlertsConfig, type AlertsConfig } from "@/lib/alerts/config";
import { resetVerifyCache } from "@/lib/alerts/verify-cache";
import { closeStore, getStore } from "@/lib/store/store";
import { GET as getAlerts } from "./route";
import { PUT as putConfig } from "./config/route";
import { POST as postOverride } from "./rules/[ruleId]/override/route";
import { POST as postRule } from "./rules/route";
import { DELETE as deleteRule } from "./rules/[ruleId]/route";
import { POST as postMute, DELETE as deleteMute } from "./mutes/route";
import { POST as postTest } from "./test/route";
import { GET as getSettings } from "../settings/route";
import { GET as getServices } from "../services/route";
import { GET as getEvents } from "./events/route";
import { POST as postAck } from "./events/[id]/ack/route";
import { PUT as putTelegram } from "../settings/telegram/route";

vi.mock("@/lib/config/services", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/config/services")>()),
  getServicesConfig: async () => testConfig,
  getServicesConfigStatus: () => ({ path: "/x/services.json", loadedAt: "2026-11-28T12:00:00.000Z" }),
}));

const TOKEN = "123456:SECRET-TOKEN-VALUE";
let dir: string;
const saved = { ...process.env };

const call = (handler: (r: Request, c: never) => Promise<Response>, action: string | null, init: { method?: string; body?: unknown; headers?: Record<string, string>; params?: object } = {}) =>
  handler(
    new Request("http://obsy.test/api", {
      method: init.method ?? "POST",
      headers: { "content-type": "application/json", ...(action ? { "x-obsy-action": action } : {}), ...init.headers },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }),
    { params: Promise.resolve(init.params ?? {}) } as never,
  );
const stored = (): AlertsConfig => {
  try {
    return JSON.parse(readFileSync(path.join(dir, "alerts.json"), "utf8"));
  } catch {
    return defaultAlertsConfig(); // nothing was written
  }
};
const seed = (config: AlertsConfig) => writeFileSync(path.join(dir, "alerts.json"), JSON.stringify(config));

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "obsy-alerts-api-"));
  process.env.OBSY_CONFIG_DIR = dir;
  delete process.env.OBSY_OWNER_LOGIN;
  getStore(":memory:");
  resetVerifyCache();
});

afterEach(() => {
  alertsConfigFile(dir).close();
  closeStore();
  // Keep the same object: the process-wide notifier holds a reference to it.
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  vi.unstubAllGlobals();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

describe("write guard", () => {
  it("rejects a missing or wrong x-obsy-action with 400 on every write endpoint", async () => {
    const calls: Array<[typeof postOverride, string, object]> = [
      [putConfig as never, "alerts-config", { method: "PUT", body: {} }],
      [postOverride, "alerts-override", { body: {}, params: { ruleId: "host-memory" } }],
      [postRule as never, "alerts-rule", { body: {} }],
      [deleteRule as never, "alerts-rule", { method: "DELETE", params: { ruleId: "x" } }],
      [postMute as never, "alerts-mute", { body: {} }],
      [deleteMute as never, "alerts-mute", { method: "DELETE", body: {} }],
      [postTest as never, "alerts-test", {}],
      [postAck as never, "alerts-ack", { params: { id: "x" } }],
      [putTelegram as never, "settings-telegram", { method: "PUT", body: {} }],
    ];
    for (const [handler, action, init] of calls) {
      expect((await call(handler, null, init)).status, action).toBe(400);
      expect((await call(handler, "restart", init)).status, action).toBe(400);
    }
  });

  it("answers 403 when OBSY_OWNER_LOGIN is set and the Tailscale login differs or is missing", async () => {
    process.env.OBSY_OWNER_LOGIN = "me@github";
    const init = { body: { enabled: false }, params: { ruleId: "host-memory" } };
    expect((await call(postOverride, "alerts-override", init)).status).toBe(403);
    expect((await call(postOverride, "alerts-override", { ...init, headers: { "tailscale-user-login": "other@github" } })).status).toBe(403);
    expect((await call(postOverride, "alerts-override", { ...init, headers: { "tailscale-user-login": "Me@GitHub" } })).status).toBe(200);
  });
});

describe("overrides", () => {
  const override = (body: object, ruleId = "host-memory") => call(postOverride, "alerts-override", { body, params: { ruleId } });

  it("adds, changes and removes an override; an override left empty is dropped", async () => {
    expect((await override({ threshold: 85 })).status).toBe(200);
    expect(stored().overrides).toEqual([{ rule: "host-memory", threshold: 85 }]);
    await override({ for: "10m", enabled: false });
    expect(stored().overrides).toEqual([{ rule: "host-memory", threshold: 85, enabled: false, for: "10m" }]);
    await override({ threshold: 80 });
    expect(stored().overrides![0].threshold).toBe(80);
    await override({ threshold: null, for: null, enabled: null });
    expect(stored().overrides).toEqual([]);
  });

  it("keeps rule-wide and per-service overrides apart", async () => {
    await override({ threshold: 1500, service: "expense-tracker" }, "slow-response");
    await override({ threshold: 3000 }, "slow-response");
    expect(stored().overrides).toEqual([
      { rule: "slow-response", service: "expense-tracker", threshold: 1500 },
      { rule: "slow-response", threshold: 3000 },
    ]);
  });

  it("answers 404 for unknown rules and 400 for malformed bodies", async () => {
    expect((await override({ enabled: false }, "nope")).status).toBe(404);
    expect((await override({ threshold: "high" })).status).toBe(400);
    expect((await override({ colour: 1 })).status).toBe(400);
    expect((await override({ service: 4 })).status).toBe(400);
  });

  it("answers 404 for a service that does not exist (a typo would match nothing)", async () => {
    expect((await override({ enabled: false, service: "expnse-tracker" }, "service-down")).status).toBe(404);
    expect((await override({ threshold: 95, service: "host" })).status).toBe(200);
    const rule = (body: object) => call(postRule as never, "alerts-rule", { body: { name: "p95", metric: "service.p95_ms", above: 800, severity: "critical", ...body } });
    expect((await rule({ service: "expnse" })).status).toBe(404);
    expect((await rule({ service: "host" })).status).toBe(404);
    expect((await rule({ service: "expense-tracker" })).status).toBe(201);
    const mute = (body: object) => call(postMute as never, "alerts-mute", { body: { duration: "1h", ...body } });
    expect((await mute({ service: "expnse" })).status).toBe(404);
    expect((await mute({ service: "host" })).status).toBe(201);
    expect(stored().mutes).toEqual([expect.objectContaining({ service: "host" })]);
  });

  it("answers 422 with the validator's messages", async () => {
    const response = await override({ for: "soon" });
    expect(response.status).toBe(422);
    const body = await response.json();
    expect(body.errors[0]).toMatch(/overrides\[0\]\.for: must be a duration/);
    expect(stored().overrides ?? []).toEqual([]);
    const fixed = await override({ threshold: 50 }, "service-down");
    expect(fixed.status).toBe(422);
    expect((await fixed.json()).errors[0]).toMatch(/has no threshold to change/);
  });

  it("a whole-file PUT and a concurrent edit do not lose each other's change", async () => {
    const [edit, put] = await Promise.all([
      override({ threshold: 85 }),
      call(putConfig as never, "alerts-config", { method: "PUT", body: { version: 2, defaults: true, mutes: [{ service: "host", until: null }] } }),
    ]);
    expect([edit.status, put.status]).toEqual([200, 200]);
    expect(stored()).toMatchObject({ overrides: [{ rule: "host-memory", threshold: 85 }], mutes: [{ service: "host", until: null }] });
  });

  it("refuses to edit while alerts.json on disk is invalid", async () => {
    writeFileSync(path.join(dir, "alerts.json"), "{ not json");
    const response = await override({ enabled: false });
    expect(response.status).toBe(409);
  });
});

describe("custom rules", () => {
  const rule = { name: "Expense p95 slow", service: "expense-tracker", metric: "service.p95_ms", above: 800, for: "10m", severity: "warning" };

  it("creates with a generated id, updates by id, and deletes with its overrides and mutes", async () => {
    const created = await call(postRule, "alerts-rule", { body: rule });
    expect(created.status).toBe(201);
    const { rule: saved } = await created.json();
    expect(saved.id).toBe("expense-p95-slow");
    expect((await (await call(postRule, "alerts-rule", { body: { ...rule, name: "Expense p95 slow" } })).json()).rule.id).toBe("expense-p95-slow-2");

    const updated = await call(postRule, "alerts-rule", { body: { ...rule, id: saved.id, above: 900 } });
    expect(updated.status).toBe(200);
    expect(stored().rules!.find((r) => r.id === saved.id)!.above).toBe(900);

    await call(postOverride, "alerts-override", { body: { enabled: false }, params: { ruleId: saved.id } });
    await call(postMute, "alerts-mute", { body: { rule: saved.id, duration: "1h" } });
    const deleted = await call(deleteRule, "alerts-rule", { method: "DELETE", params: { ruleId: saved.id } });
    expect(deleted.status).toBe(200);
    expect(stored().rules!.map((r) => r.id)).toEqual(["expense-p95-slow-2"]);
    expect(stored().overrides).toEqual([]);
    expect(stored().mutes).toEqual([]);
  });

  it("validates: 422 for bad rules, 400 for unknown fields, 400 deleting a default, 404 deleting an unknown rule", async () => {
    const bad = await call(postRule, "alerts-rule", { body: { ...rule, metric: "nope", above: undefined, below: undefined } });
    expect(bad.status).toBe(422);
    const errors: string[] = (await bad.json()).errors;
    expect(errors.some((e) => e.includes(".metric: must be one of"))).toBe(true);
    expect(errors.some((e) => e.includes('needs exactly one of "above" or "below"'))).toBe(true);
    expect((await call(postRule, "alerts-rule", { body: { ...rule, id: "host-memory" } })).status).toBe(422);
    expect((await call(postRule, "alerts-rule", { body: { ...rule, service: "host" , metric: "host.cpu.percent"} })).status).toBe(422);
    expect((await call(postRule, "alerts-rule", { body: { ...rule, extra: 1 } })).status).toBe(400);
    expect((await call(deleteRule, "alerts-rule", { method: "DELETE", params: { ruleId: "host-memory" } })).status).toBe(400);
    expect((await call(deleteRule, "alerts-rule", { method: "DELETE", params: { ruleId: "ghost" } })).status).toBe(404);
    expect(stored().rules ?? []).toEqual([]);
  });
});

describe("mutes", () => {
  it("adds timed and until-resolved mutes, replaces the same scope and removes by scope", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    expect((await call(postMute, "alerts-mute", { body: { service: "expense-tracker", duration: "8h" } })).status).toBe(201);
    await call(postMute, "alerts-mute", { body: { rule: "host-memory", service: "host", duration: "resolved" } });
    expect(stored().mutes).toEqual([
      { service: "expense-tracker", until: new Date(T0 + 8 * 3_600_000).toISOString(), createdAt: new Date(T0).toISOString() },
      { rule: "host-memory", service: "host", until: null, createdAt: new Date(T0).toISOString() },
    ]);
    await call(postMute, "alerts-mute", { body: { service: "expense-tracker", duration: "1h" } });
    expect(stored().mutes).toHaveLength(2);
    expect(stored().mutes!.find((m) => m.service === "expense-tracker")!.until).toBe(new Date(T0 + 3_600_000).toISOString());

    const removed = await (await call(deleteMute, "alerts-mute", { method: "DELETE", body: { service: "expense-tracker" } })).json();
    expect(removed.removed).toBe(1);
    expect(stored().mutes).toHaveLength(1);
  });

  it("prunes expired mutes on every write, but keeps until-resolved ones", async () => {
    seed({
      ...defaultAlertsConfig(),
      mutes: [
        { service: "old", until: new Date(T0 - 1000).toISOString() },
        { service: "later", until: new Date(T0 + 3_600_000).toISOString() },
        { service: "forever", until: null },
      ],
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    await call(postOverride, "alerts-override", { body: { enabled: false }, params: { ruleId: "host-memory" } });
    expect(stored().mutes!.map((m) => m.service)).toEqual(["later", "forever"]);
  });

  it("rejects bad durations and unknown rules", async () => {
    expect((await call(postMute, "alerts-mute", { body: { duration: "2h" } })).status).toBe(400);
    expect((await call(postMute, "alerts-mute", { body: { rule: "ghost", duration: "1h" } })).status).toBe(404);
  });
});

describe("PUT /api/alerts/config", () => {
  it("saves a valid file and answers 422 with every error otherwise", async () => {
    const ok = await call(putConfig, "alerts-config", { method: "PUT", body: { version: 2, defaults: false } });
    expect(ok.status).toBe(200);
    expect(stored().defaults).toBe(false);
    const bad = await call(putConfig, "alerts-config", { method: "PUT", body: { version: 1, rules: [{ id: "A" }] } });
    expect(bad.status).toBe(422);
    expect((await bad.json()).errors.length).toBeGreaterThan(2);
    expect(stored().defaults).toBe(false);
    expect((await call(putConfig, "alerts-config", { method: "PUT", body: [] })).status).toBe(400);
  });
});

describe("GET /api/alerts", () => {
  it("returns rules, catalogue, config and filtered events", async () => {
    const engine = getAlertEngine();
    const config = defaultAlertsConfig();
    engine.evaluate(cycle({ at: T0, config: testConfig, system: { memoryPercent: 95 } as never }), config);
    const store = getStore(":memory:");
    store.insertAlertEvent({ id: "e1", ruleId: "host-memory", target: "host", severity: "critical", state: "resolved", value: 95, threshold: 90, message: "m", source: "engine", startedAt: T0, resolvedAt: T0 + 60_000 });
    store.insertAlertEvent({ id: "e2", ruleId: "service-down", target: "expense-tracker:web", severity: "critical", state: "firing", value: null, threshold: null, message: "m", source: "engine", startedAt: T0, resolvedAt: null });

    const body = await (await getAlerts(new Request("http://obsy.test/api/alerts"))).json();
    expect(Object.keys(body)).toEqual(expect.arrayContaining(["active", "rules", "catalogue", "config", "configStatus", "events", "services"]));
    expect(body.catalogue.length).toBeGreaterThan(10);
    expect(body.rules.some((r: { id: string }) => r.id === "host-memory")).toBe(true);
    expect(body.events.map((e: { id: string }) => e.id).sort()).toEqual(["e1", "e2"]);
    expect(body.events.find((e: { id: string }) => e.id === "e1").ruleName).toBe("Host RAM");

    const firing = await (await getAlerts(new Request("http://obsy.test/api/alerts?state=firing&service=expense-tracker"))).json();
    expect(firing.events.map((e: { id: string }) => e.id)).toEqual(["e2"]);
    expect((await getAlerts(new Request("http://obsy.test/api/alerts?state=weird"))).status).toBe(400);
  });
});

describe("edits show up immediately", () => {
  it("GET /api/alerts re-expands rules for the saved config without waiting for the next cycle", async () => {
    getAlertEngine().evaluate(cycle({ at: T0, config: testConfig }), defaultAlertsConfig());
    await call(postOverride, "alerts-override", { body: { threshold: 77 }, params: { ruleId: "host-memory" } });
    await call(postRule, "alerts-rule", { body: { name: "Load", metric: "host.load1", above: 6, severity: "info" } });
    await call(postMute, "alerts-mute", { body: { rule: "host-cpu", service: "host", duration: "1h" } });
    const body = await (await getAlerts(new Request("http://obsy.test/api/alerts"))).json();
    const rule = (id: string) => body.rules.find((r: { id: string }) => r.id === id);
    expect(rule("host-memory").instances[0].threshold).toBe(77);
    expect(rule("load").source).toBe("custom");
    expect(rule("host-cpu").instances[0].muted).toBe(true);
  });
});

describe("Telegram settings and GET /api/settings", () => {
  it("updates only channels.telegram and keeps every other part of alerts.json", async () => {
    seed({
      version: 2,
      defaults: false,
      channels: { telegram: { enabled: true, notifyResolved: true, repeat: "12h" } },
      overrides: [{ rule: "host-memory", threshold: 85 }],
      rules: [{ id: "mine", name: "Mine", metric: "host.cpu.percent", above: 50, severity: "info" }],
      mutes: [{ service: "forever", until: null }],
    });
    const response = await call(putTelegram, "settings-telegram", { method: "PUT", body: { notifyResolved: false, quietHours: { from: "23:00", to: "07:00" } } });
    expect(response.status).toBe(200);
    const after = stored();
    expect(after.channels!.telegram).toEqual({ enabled: true, notifyResolved: false, repeat: "12h", quietHours: { from: "23:00", to: "07:00" } });
    expect(after.defaults).toBe(false);
    expect(after.overrides).toEqual([{ rule: "host-memory", threshold: 85 }]);
    expect(after.rules).toHaveLength(1);
    expect(after.mutes).toEqual([{ service: "forever", until: null }]);

    await call(putTelegram, "settings-telegram", { method: "PUT", body: { quietHours: null, repeat: null, enabled: false } });
    expect(stored().channels!.telegram).toEqual({ enabled: false, notifyResolved: false, repeat: null, quietHours: null });
  });

  it("answers 422 for invalid values and 400 for unknown fields, without changing the file", async () => {
    seed(defaultAlertsConfig());
    const bad = await call(putTelegram, "settings-telegram", { method: "PUT", body: { quietHours: { from: "25:00", to: "07:00" }, repeat: "often" } });
    expect(bad.status).toBe(422);
    expect((await bad.json()).errors).toHaveLength(2);
    expect((await call(putTelegram, "settings-telegram", { method: "PUT", body: { token: "x" } })).status).toBe(400);
    expect(stored()).toEqual(defaultAlertsConfig());
  });

  it("never contains the bot token, and verifies at most once per 10 minutes", async () => {
    process.env.TELEGRAM_BOT_TOKEN = TOKEN;
    process.env.TELEGRAM_CHAT_ID = "987654321";
    process.env.OBSY_OWNER_LOGIN = "me@github";
    const fetchMock = vi.fn(async (url: string) => new Response(JSON.stringify(String(url).endsWith("/getMe") ? { ok: true, result: { username: "obsy_test_bot" } } : { ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const first = await getSettings(new Request("http://obsy.test/api/settings"));
    const text = JSON.stringify(await first.json());
    const second = JSON.stringify(await (await getSettings(new Request("http://obsy.test/api/settings"))).json());
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/getMe"))).toHaveLength(1);
    for (const serialized of [text, second]) {
      expect(serialized).not.toContain("SECRET-TOKEN-VALUE");
      expect(serialized).not.toContain("123456:");
      expect(serialized).not.toContain("987654321");
      expect(serialized).not.toContain("me@github");
    }
    const body = JSON.parse(text);
    expect(body.telegram).toMatchObject({ configured: true, chatIdMasked: "…4321", verify: { ok: true, username: "obsy_test_bot" } });
    expect(body.access).toEqual({ ownerRestricted: true });
    expect(body.config.alerts.path).toContain("alerts.json");
    expect(body.storage.rows).toBeDefined();
    expect(body.storage.retention).toEqual({ rawDays: 7, hourlyDays: 90 });
    expect(body.process.rssBytes).toBeGreaterThan(0);
    expect(body.process.version).toMatch(/^\d/);
  });

  it("does not verify when Telegram is not configured", async () => {
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.TELEGRAM_CHAT_ID;
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const body = await (await getSettings(new Request("http://obsy.test/api/settings"))).json();
    expect(body.telegram).toMatchObject({ configured: false, verify: null, chatIdMasked: null });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("AI & integrations settings and read access", () => {
  const SECRETS = { OBSY_API_TOKEN: "tok-READ-123", OBSY_AI_TOKEN: "tok-AI-456", OBSY_WEBHOOK_SECRET: "tok-HOOK-789" };

  it("reports the three tokens as booleans and never serializes a secret value", async () => {
    Object.assign(process.env, SECRETS);
    seed({ ...defaultAlertsConfig(), channels: { webhook: { enabled: true, url: "https://hooks.test/path?key=URL-SECRET-000" } } } as AlertsConfig);
    const response = await getSettings(new Request("http://obsy.test/api/settings"));
    const text = JSON.stringify(await response.json());
    for (const value of [...Object.values(SECRETS), "URL-SECRET-000", "/path"]) expect(text).not.toContain(value);
    const body = JSON.parse(text);
    expect(body.integrations.tokens).toEqual({ OBSY_API_TOKEN: true, OBSY_AI_TOKEN: true, OBSY_WEBHOOK_SECRET: true });
    expect(body.integrations.webhook).toMatchObject({ configured: true, enabled: true, urlHost: "https://hooks.test", signed: true });
    expect(body.integrations.secretsEnvLines).toHaveLength(3);
  });

  it("keeps /api/settings and the service config browser-only, even with a valid read token", async () => {
    process.env.OBSY_API_TOKEN = SECRETS.OBSY_API_TOKEN;
    const headers = { authorization: `Bearer ${SECRETS.OBSY_API_TOKEN}` };
    expect((await getSettings(new Request("http://obsy.test/api/settings", { headers }))).status).toBe(403);
    expect((await getServices(new Request("http://obsy.test/api/services", { headers }))).status).toBe(403);
  });

  it("never shows the webhook URL's path or query in GET /api/alerts or the PUT /api/alerts/config answer", async () => {
    process.env.OBSY_API_TOKEN = SECRETS.OBSY_API_TOKEN;
    const config = { ...defaultAlertsConfig(), channels: { webhook: { enabled: true, url: "https://user:pw@hooks.test/path/URL-SECRET-111?key=URL-SECRET-000" } } } as AlertsConfig;
    seed(config);
    for (const headers of [{}, { authorization: `Bearer ${SECRETS.OBSY_API_TOKEN}` }] as Record<string, string>[]) {
      const text = JSON.stringify(await (await getAlerts(new Request("http://obsy.test/api/alerts", { headers }))).json());
      for (const secret of ["URL-SECRET-000", "URL-SECRET-111", "pw@"]) expect(text).not.toContain(secret);
      expect(JSON.parse(text).config.channels.webhook).toMatchObject({ enabled: true, url: "https://hooks.test" });
    }
    const put = await call(putConfig, "alerts-config", { method: "PUT", body: config });
    expect(put.status).toBe(200);
    expect(JSON.stringify(await put.json())).not.toContain("URL-SECRET");
    expect(stored().channels?.webhook?.url).toBe(config.channels!.webhook!.url);
  });

  it("lets GET /api/alerts and /api/alerts/events through with the read token only", async () => {
    process.env.OBSY_API_TOKEN = SECRETS.OBSY_API_TOKEN;
    const good = { authorization: `Bearer ${SECRETS.OBSY_API_TOKEN}` };
    expect((await getAlerts(new Request("http://obsy.test/api/alerts", { headers: good }))).status).toBe(200);
    expect((await getAlerts(new Request("http://obsy.test/api/alerts", { headers: { authorization: "Bearer nope" } }))).status).toBe(401);
    expect((await getAlerts(new Request("http://obsy.test/api/alerts", { headers: { authorization: `Bearer ${SECRETS.OBSY_API_TOKEN}`.replace("READ", "AI") } }))).status).toBe(401);
    expect((await getEvents(new Request("http://obsy.test/api/alerts/events", { headers: good }))).status).toBe(200);
    expect((await getAlerts(new Request("http://obsy.test/api/alerts"))).status).toBe(200);
  });
});

describe("POST /api/alerts/test", () => {
  it("returns the per-notifier results and the Telegram status, and sends through the fake API", async () => {
    process.env.TELEGRAM_BOT_TOKEN = TOKEN;
    process.env.TELEGRAM_CHAT_ID = "987654321";
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const body = await (await call(postTest, "alerts-test")).json();
    expect(body.results.map((r: { notifier: string; ok: boolean }) => [r.notifier, r.ok])).toEqual(expect.arrayContaining([["telegram", true]]));
    expect(body.telegram.configured).toBe(true);
    expect(JSON.stringify(body)).not.toContain("SECRET-TOKEN-VALUE");
    expect(fetchMock).toHaveBeenCalled();
  });
});

// The engine caches the store it opened: start from a fresh one that opens this test's store.
const freshEngine = () => {
  delete (globalThis as { __obsyAlertEngine?: unknown }).__obsyAlertEngine;
};

describe("POST /api/alerts/test bodies", () => {
  beforeEach(freshEngine);
  const send = (body?: unknown) => call(postTest, "alerts-test", { body });

  it("keeps the empty-body behaviour and reports eventId, kind and stored", async () => {
    const body = await (await send()).json();
    expect(body).toMatchObject({ kind: "firing", stored: true, telegram: expect.any(Object) });
    expect(getStore(":memory:").getAlertEvent(body.eventId)).toMatchObject({ test: true, state: "firing" });
  });

  it("tests a rule with a severity, an ai event, and resolves it", async () => {
    getAlertEngine().evaluate(cycle({ at: T0, config: testConfig, system: { memoryPercent: 10 } as never }), defaultAlertsConfig());
    const rule = await (await send({ ruleId: "host-memory", severity: "info" })).json();
    expect(getStore(":memory:").getAlertEvent(rule.eventId)).toMatchObject({ ruleId: "host-memory", severity: "info", test: true });
    const ai = await (await send({ source: "ai", severity: "warning" })).json();
    expect(getStore(":memory:").getAlertEvent(ai.eventId)).toMatchObject({ source: "ai", test: true });
    const resolved = await send({ kind: "resolved", eventId: ai.eventId });
    expect(resolved.status).toBe(200);
    expect((await resolved.json()).kind).toBe("resolved");
    expect(getStore(":memory:").getAlertEvent(ai.eventId)!.state).toBe("resolved");
  });

  it("answers 503 before the first cycle for rule tests, and 413 for an oversized body", async () => {
    const early = await send({ ruleId: "host-memory" });
    expect(early.status).toBe(503);
    expect((await early.json()).error).toMatch(/still loading/);
    expect((await send({ ruleId: "x".repeat(20_000) })).status).toBe(413);
  });

  it("answers 400 for bad input, 404 for an unknown test event", async () => {
    getAlertEngine().evaluate(cycle({ at: T0, config: testConfig, system: { memoryPercent: 10 } as never }), defaultAlertsConfig());
    for (const bad of [{ kind: "x" }, { severity: "high" }, { source: "engine" }, { nope: 1 }, { ruleId: 5 }, [], { ruleId: "no-such-rule" }, { kind: "resolved" }]) {
      expect((await send(bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await call(postTest, "alerts-test", { body: undefined, headers: {} })).status).toBe(200);
    expect((await send({ kind: "resolved", eventId: "missing" })).status).toBe(404);
  });
});

describe("POST /api/alerts/events/[id]/ack", () => {
  beforeEach(freshEngine);
  const ack = (id: string, headers: Record<string, string> = {}) => call(postAck as never, "alerts-ack", { params: { id }, headers });

  it("acks once, is idempotent, records the Tailscale login, and 404s for unknown ids", async () => {
    const { eventId } = await (await call(postTest, "alerts-test", { body: {} })).json();
    const first = await ack(eventId, { "tailscale-user-login": "Me@GitHub" });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ changed: true, event: { id: eventId, ackedBy: "me@github", ackSource: "web", ackedAt: expect.any(Number) } });
    const second = await (await ack(eventId)).json();
    expect(second).toMatchObject({ changed: false, event: { ackedBy: "me@github" } });
    expect((await ack("missing")).status).toBe(404);
    expect((await call(postAck as never, null, { params: { id: eventId } })).status).toBe(400);
  });

  it("defaults the actor to web and rejects bearer tokens", async () => {
    const { eventId } = await (await call(postTest, "alerts-test", { body: {} })).json();
    expect((await (await ack(eventId)).json()).event.ackedBy).toBe("web");
    expect((await ack(eventId, { authorization: "Bearer whatever" })).status).toBe(403);
  });
});

describe("test events in history", () => {
  it("exposes ack/test fields, names AI test events and filters with test=", async () => {
    const store = getStore(":memory:");
    store.insertAlertEvent({ id: "real", ruleId: "host-memory", target: "host", severity: "critical", state: "firing", value: 95, threshold: 90, message: "m", source: "engine", startedAt: T0, resolvedAt: null });
    store.insertAlertEvent({ id: "t1", ruleId: "ai", target: "host", severity: "info", state: "firing", value: null, threshold: null, message: "Test alert\nbody", source: "ai", startedAt: T0, resolvedAt: null, test: true });
    const ids = async (url: string) => ((await (await getAlerts(new Request(url))).json()).events as { id: string }[]).map((e) => e.id).sort();
    expect(await ids("http://obsy.test/api/alerts")).toEqual(["real", "t1"]);
    expect(await ids("http://obsy.test/api/alerts?test=exclude")).toEqual(["real"]);
    expect(await ids("http://obsy.test/api/alerts?test=only")).toEqual(["t1"]);
    expect((await getAlerts(new Request("http://obsy.test/api/alerts?test=maybe"))).status).toBe(400);
    const body = await (await getAlerts(new Request("http://obsy.test/api/alerts"))).json();
    expect(body.events.find((e: { id: string }) => e.id === "t1")).toMatchObject({ ruleName: "Test alert", test: true, ackedAt: null, ackedBy: null, ackSource: null });

    const evIds = async (q: string) => ((await (await getEvents(new Request(`http://obsy.test/api/alerts/events${q}`))).json()).events as { id: string }[]).map((e) => e.id).sort();
    expect(await evIds("?test=exclude")).toEqual(["real"]);
    expect(await evIds("?test=only")).toEqual(["t1"]);
    expect((await getEvents(new Request("http://obsy.test/api/alerts/events?test=x"))).status).toBe(400);
  });
});
