import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { DAY_MS, HOUR_MS, MIGRATIONS, RETENTION } from "./schema";
import { closeStore, getStore, openStore } from "./store";
import type { Store } from "./types";

const NOW = Date.UTC(2026, 10, 27, 12, 0, 0);
const MIN = 60_000;

let store: Store | undefined;
const mk = () => (store = openStore(":memory:"));
afterEach(() => {
  store?.close();
  store = undefined;
  closeStore();
});

const host = (ts: number, cpu: number) => ({
  ts, cpu, memUsed: 100, memTotal: 200, diskUsed: 10, diskTotal: 20, netRx: 5, netTx: 6, load1: 0.5,
});

describe("schema", () => {
  it("migrates an empty file db, is reopenable, and sets pragmas", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "obsy-store-"));
    const file = path.join(dir, "sub", "obsy.db");
    const s = openStore(file);
    expect(s.schemaVersion()).toBe(MIGRATIONS.length);
    s.insertHostSample(host(NOW, 1));
    s.close();
    const s2 = openStore(file);
    expect(s2.schemaVersion()).toBe(MIGRATIONS.length);
    const st = s2.dbStats();
    expect(st.rows.host_samples).toBe(1);
    expect(st.sizeBytes).toBeGreaterThan(0);
    expect(st.path).toBe(file);
    s2.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("closes the database when opening fails, so retries do not leak file handles", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "obsy-store-"));
    const file = path.join(dir, "obsy.db");
    fs.writeFileSync(file, "this is not a sqlite database, just some text that is long enough to have a header".repeat(20));
    const fds = () => fs.readdirSync("/proc/self/fd").length;
    expect(() => openStore(file)).toThrow();
    const before = fds();
    for (let i = 0; i < 5; i++) expect(() => openStore(file)).toThrow();
    expect(fds()).toBe(before);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("getStore returns one instance", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "obsy-store-"));
    const a = getStore(path.join(dir, "a.db"));
    expect(getStore()).toBe(a);
    closeStore();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("history", () => {
  it("downsamples to about `points` buckets with avg/min/max", () => {
    const s = mk();
    for (let i = 0; i < 360; i++) s.insertHostSample(host(NOW - 360 * MIN + i * MIN, i));
    const pts = s.queryHostHistory({ from: NOW - 360 * MIN, to: NOW, points: 60, now: NOW });
    expect(pts.length).toBeGreaterThanOrEqual(59);
    expect(pts.length).toBeLessThanOrEqual(61);
    const first = pts[0];
    expect(first.cpuMin).toBe(0);
    expect(first.cpuMax).toBe(5);
    expect(first.cpu).toBeCloseTo(2.5);
    const all = s.queryHostHistory({ from: NOW - 360 * MIN, to: NOW, points: 1000, now: NOW });
    expect(all.length).toBe(360);
  });

  it("container history filters by container and batches inserts", () => {
    const s = mk();
    s.insertContainerSamples([
      { ts: NOW, container: "a", cpu: 10, mem: 100, memLimit: 200, running: true, restarts: 1 },
      { ts: NOW, container: "b", cpu: 50, mem: 100, memLimit: 200, running: false, restarts: 3 },
    ]);
    const pts = s.queryContainerHistory({ container: "b", from: NOW - MIN, to: NOW + MIN, now: NOW });
    expect(pts).toHaveLength(1);
    expect(pts[0].cpu).toBe(50);
    expect(pts[0].running).toBe(0);
    expect(pts[0].restarts).toBe(3);
  });

  it("service metrics keep nulls out of averages", () => {
    const s = mk();
    s.insertServiceMetrics([
      { ts: NOW - 2 * MIN, serviceId: "x", reqPerMin: 10, errorRate: null, p95Ms: null, heartbeatAgeS: 5 },
      { ts: NOW - MIN, serviceId: "x", reqPerMin: 20, errorRate: 0.5, p95Ms: 100, heartbeatAgeS: null },
    ]);
    const [p] = s.queryServiceMetricsHistory({ serviceId: "x", from: NOW - 10 * MIN, to: NOW, points: 1, now: NOW });
    expect(p.reqPerMin).toBe(15);
    expect(p.errorRate).toBe(0.5);
    expect(p.heartbeatAgeS).toBe(5);
  });

  it("check history aggregates counts and latency", () => {
    const s = mk();
    s.insertCheckResult({ ts: NOW - 2 * MIN, serviceId: "x", checkId: "http", ok: true, latencyMs: 100 });
    s.insertCheckResult({ ts: NOW - MIN, serviceId: "x", checkId: "http", ok: false, latencyMs: null, error: "boom" });
    s.insertCheckResult({ ts: NOW - MIN, serviceId: "x", checkId: "tcp", ok: true, latencyMs: 20 });
    const q = { serviceId: "x", from: NOW - 10 * MIN, to: NOW, points: 1, now: NOW };
    const [all] = s.queryCheckHistory(q);
    expect(all).toMatchObject({ count: 3, okCount: 2, maxLatencyMs: 100 });
    const [http] = s.queryCheckHistory({ ...q, checkId: "http" });
    expect(http).toMatchObject({ count: 2, okCount: 1, avgLatencyMs: 100 });
  });
});

describe("retention", () => {
  const old = NOW - 10 * DAY_MS;

  function seed(s: Store) {
    for (let i = 0; i < 120; i++) {
      s.insertHostSample(host(old + i * MIN, i)); // two hours
      s.insertCheckResult({ ts: old + i * MIN, serviceId: "x", checkId: "c", ok: i % 4 !== 0, latencyMs: 10 });
    }
    s.insertContainerSamples([{ ts: old, container: "a", cpu: 1, mem: 1, memLimit: 2, running: true, restarts: 0 }]);
    s.insertServiceMetrics([{ ts: old, serviceId: "x", reqPerMin: 1, errorRate: 0, p95Ms: 1, heartbeatAgeS: 1 }]);
    s.insertHostSample(host(NOW - MIN, 99));
  }

  it("rolls up idempotently, then deletes old raw rows and keeps recent ones", () => {
    const s = mk();
    seed(s);
    const r1 = s.runMaintenance(NOW);
    expect(r1.deletedRaw).toBeGreaterThan(0);
    const stats1 = s.dbStats().rows;
    expect(stats1.host_samples).toBe(1);
    expect(stats1.check_results).toBe(0);
    const r2 = s.runMaintenance(NOW);
    expect(r2.deletedRaw).toBe(0);
    expect(s.dbStats().rows).toEqual(stats1);
    expect(stats1.host_hourly).toBeGreaterThanOrEqual(2);
    expect(stats1.container_hourly).toBe(1);
    expect(stats1.service_metrics_hourly).toBe(1);

    // history across the boundary reads hourly + raw
    const pts = s.queryHostHistory({ from: old - HOUR_MS, to: NOW, points: 10, now: NOW });
    expect(pts.length).toBeGreaterThan(0);
    const total = pts.length;
    expect(total).toBeLessThanOrEqual(11);
    expect(pts[0].ts % HOUR_MS).toBe(0);
    expect(pts[pts.length - 1].cpu).toBe(99);
    const first = pts[0];
    expect(first.cpuMin).toBe(0);
    expect(first.cpuMax).toBe(119);
    expect(first.cpu).toBeCloseTo(59.5);

    const ch = s.queryCheckHistory({ serviceId: "x", from: old - HOUR_MS, to: old + 3 * HOUR_MS, now: NOW });
    expect(ch.reduce((a, p) => a + p.count, 0)).toBe(120);
  });

  it("raw boundary: ranges inside 7 days use raw rows", () => {
    const s = mk();
    s.insertHostSample(host(NOW - 6 * DAY_MS, 7));
    s.insertHostSample(host(NOW - 6 * DAY_MS + MIN, 9));
    const pts = s.queryHostHistory({ from: NOW - 7 * DAY_MS + HOUR_MS, to: NOW, points: 100000, now: NOW });
    expect(pts).toHaveLength(2);
    const coarse = s.queryHostHistory({ from: NOW - 8 * DAY_MS, to: NOW, points: 100, now: NOW });
    expect(coarse).toHaveLength(1);
    expect(coarse[0].cpu).toBe(8);
  });

  it("does not roll up the incomplete boundary hour", () => {
    const s = mk();
    const cutoff = Math.floor((NOW - RETENTION.rawMs) / HOUR_MS) * HOUR_MS;
    s.insertHostSample(host(cutoff - MIN, 1));
    s.insertHostSample(host(cutoff + MIN, 2));
    s.runMaintenance(NOW);
    const rows = s.dbStats().rows;
    expect(rows.host_samples).toBe(1);
    expect(rows.host_hourly).toBe(1);
  });

  it("prunes hourly after 90 days and alert events after 365 days", () => {
    const s = mk();
    s.insertHostSample(host(NOW - 100 * DAY_MS, 1));
    s.insertHostSample(host(NOW - 20 * DAY_MS, 1));
    s.runMaintenance(NOW - 95 * DAY_MS + 7 * DAY_MS); // rolls both? only the first
    s.runMaintenance(NOW);
    const rows = s.dbStats().rows;
    expect(rows.host_samples).toBe(0);
    expect(rows.host_hourly).toBe(1);
    const ev = (id: string, startedAt: number, resolvedAt: number | null) => ({
      id, ruleId: "r", target: "t", severity: "critical", state: resolvedAt ? "resolved" : "firing",
      value: 1, threshold: 2, message: "m", source: "s", startedAt, resolvedAt,
    });
    s.insertAlertEvent(ev("old", NOW - 400 * DAY_MS, NOW - 399 * DAY_MS));
    s.insertAlertEvent(ev("openold", NOW - 400 * DAY_MS, null));
    s.insertAlertEvent(ev("new", NOW - DAY_MS, null));
    const r = s.runMaintenance(NOW);
    expect(r.deletedAlertEvents).toBe(2);
    expect(s.listAlertEvents({}).map((e) => e.id).sort()).toEqual(["new"]);
  });
});

describe("uptime", () => {
  it("computes percent, null when empty, and combines raw + hourly", () => {
    const s = mk();
    expect(s.queryUptime({ serviceId: "x", from: 0, to: NOW }).percent).toBeNull();
    const old = NOW - 20 * DAY_MS;
    for (let i = 0; i < 10; i++) s.insertCheckResult({ ts: old + i * MIN, serviceId: "x", checkId: "c", ok: i < 8 });
    for (let i = 0; i < 10; i++) s.insertCheckResult({ ts: NOW - i * MIN, serviceId: "x", checkId: "c", ok: i < 5 });
    s.insertCheckResult({ ts: NOW - MIN, serviceId: "y", checkId: "c", ok: false });
    const before = s.queryUptime({ serviceId: "x", from: old - DAY_MS, to: NOW });
    expect(before).toEqual({ total: 20, ok: 13, percent: 65 });
    s.runMaintenance(NOW);
    expect(s.queryUptime({ serviceId: "x", from: old - DAY_MS, to: NOW })).toEqual(before);
    expect(s.queryUptime({ serviceId: "x", checkId: "zzz", from: 0, to: NOW }).total).toBe(0);
  });

  it("builds one bar per day and fills gaps", () => {
    const s = mk();
    const today = Math.floor(NOW / DAY_MS) * DAY_MS;
    s.insertCheckResult({ ts: today + MIN, serviceId: "x", checkId: "c", ok: true });
    s.insertCheckResult({ ts: today + 2 * MIN, serviceId: "x", checkId: "c", ok: false });
    s.insertCheckResult({ ts: today - 30 * DAY_MS + HOUR_MS, serviceId: "x", checkId: "c", ok: true });
    s.runMaintenance(NOW);
    const bars = s.queryUptimeBars({ serviceId: "x", days: 90, now: NOW });
    expect(bars).toHaveLength(90);
    expect(bars[89]).toEqual({ day: "2026-11-27", total: 2, ok: 1, percent: 50 });
    expect(bars[0].day).toBe("2026-08-30");
    expect(bars[59]).toMatchObject({ day: "2026-10-28", total: 1, ok: 1, percent: 100 });
    expect(bars[10]).toMatchObject({ total: 0, percent: null });
  });

  it("returns latest result per check", () => {
    const s = mk();
    s.insertCheckResult({ ts: 1, serviceId: "x", checkId: "a", ok: true, latencyMs: 5 });
    s.insertCheckResult({ ts: 2, serviceId: "x", checkId: "a", ok: false, error: "e", statusCode: 500 });
    s.insertCheckResult({ ts: 1, serviceId: "x", checkId: "b", ok: true });
    const latest = s.queryLatestCheckResults("x");
    expect(latest).toHaveLength(2);
    expect(latest[0]).toEqual({ ts: 2, serviceId: "x", checkId: "a", ok: false, latencyMs: null, statusCode: 500, error: "e" });
  });
});

describe("alerts", () => {
  it("round-trips alert state", () => {
    const s = mk();
    s.upsertAlertState({ ruleId: "r", target: "t", state: "pending", since: 1, value: 3, lastNotifiedAt: null });
    s.upsertAlertState({ ruleId: "r", target: "t", state: "firing", since: 2, value: 4, lastNotifiedAt: 5 });
    s.upsertAlertState({ ruleId: "r", target: "u", state: "ok", since: 2, value: null, lastNotifiedAt: null });
    expect(s.getAlertStates()).toEqual([
      { ruleId: "r", target: "t", state: "firing", since: 2, value: 4, lastNotifiedAt: 5, ackedAt: null },
      { ruleId: "r", target: "u", state: "ok", since: 2, value: null, lastNotifiedAt: null, ackedAt: null },
    ]);
    s.deleteAlertState("r", "t");
    expect(s.getAlertStates()).toHaveLength(1);
  });

  it("inserts, resolves and lists events with filters", () => {
    const s = mk();
    const ev = (id: string, target: string, startedAt: number) => ({
      id, ruleId: "r", target, severity: "warning", state: "firing", value: 1, threshold: 2,
      message: "m", source: "default", startedAt, resolvedAt: null,
    });
    s.insertAlertEvent(ev("1", "svc", 10));
    s.insertAlertEvent(ev("2", "svc:http", 20));
    s.insertAlertEvent(ev("3", "svc2", 30));
    s.resolveAlertEvent("1", 99);
    expect(s.listAlertEvents({}).map((e) => e.id)).toEqual(["3", "2", "1"]);
    expect(s.listAlertEvents({ serviceId: "svc" }).map((e) => e.id)).toEqual(["2", "1"]);
    expect(s.listAlertEvents({ state: "resolved" })).toMatchObject([{ id: "1", resolvedAt: 99 }]);
    expect(s.listAlertEvents({ limit: 1 })).toHaveLength(1);
  });
});

describe("acks, test alerts and telegram links", () => {
  const ev = (id: string, over: Record<string, unknown> = {}) => ({
    id, ruleId: "r", target: "t", severity: "critical", state: "firing", value: 1, threshold: 2,
    message: "m", source: "engine", startedAt: 1000, resolvedAt: null, ...over,
  });

  it("migrates a v1 database, keeping rows and defaulting new columns", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "obsy-store-"));
    const file = path.join(dir, "obsy.db");
    const raw = new DatabaseSync(file);
    raw.exec(MIGRATIONS[0]);
    raw.exec("PRAGMA user_version = 1");
    raw.exec("INSERT INTO alert_events (id, rule_id, target, severity, state, message, source, started_at) VALUES ('old','r','t','warning','firing','m','engine',5)");
    raw.exec("INSERT INTO alert_state (rule_id, target, state, since) VALUES ('r','t','firing',5)");
    raw.close();
    const s = openStore(file);
    expect(s.schemaVersion()).toBe(MIGRATIONS.length);
    expect(MIGRATIONS.length).toBe(3);
    expect(s.getAlertEvent("old")).toMatchObject({ id: "old", ackedAt: null, ackedBy: null, ackSource: null, test: false });
    expect(s.getAlertStates()[0]).toMatchObject({ ruleId: "r", ackedAt: null });
    expect(s.dbStats().rows.telegram_messages).toBe(0);
    s.close();
  });

  it("acks first-wins and reports changed", () => {
    const s = mk();
    s.insertAlertEvent(ev("a"));
    const first = s.ackAlertEvent("a", { at: 10, by: "george", source: "telegram" });
    expect(first?.changed).toBe(true);
    expect(first?.event).toMatchObject({ ackedAt: 10, ackedBy: "george", ackSource: "telegram" });
    const second = s.ackAlertEvent("a", { at: 20, by: "other", source: "web" });
    expect(second?.changed).toBe(false);
    expect(second?.event).toMatchObject({ ackedAt: 10, ackedBy: "george", ackSource: "telegram" });
    expect(s.getAlertEvent("a")).toMatchObject({ ackedAt: 10 });
  });

  it("returns null for an unknown id", () => {
    const s = mk();
    expect(s.ackAlertEvent("nope", { at: 1, by: "x", source: "web" })).toBeNull();
    expect(s.getAlertEvent("nope")).toBeNull();
  });

  it("ack also sets alert_state.acked_at for the same incident only", () => {
    const s = mk();
    s.upsertAlertState({ ruleId: "r", target: "t", state: "firing", since: 1000, value: 1, lastNotifiedAt: 1000 });
    s.upsertAlertState({ ruleId: "r", target: "other", state: "firing", since: 1000, value: 1, lastNotifiedAt: 1000 });
    s.insertAlertEvent(ev("a"));
    s.ackAlertEvent("a", { at: 50, by: "u", source: "web" });
    const byTarget = Object.fromEntries(s.getAlertStates().map((r) => [r.target, r.ackedAt]));
    expect(byTarget).toEqual({ t: 50, other: null });
    // a plain engine upsert for the same incident keeps the ack
    s.upsertAlertState({ ruleId: "r", target: "t", state: "firing", since: 1000, value: 2, lastNotifiedAt: 2000 });
    expect(s.getAlertStates().find((r) => r.target === "t")?.ackedAt).toBe(50);
    // a new incident clears it
    s.upsertAlertState({ ruleId: "r", target: "t", state: "firing", since: 3000, value: 2, lastNotifiedAt: 3000 });
    expect(s.getAlertStates().find((r) => r.target === "t")?.ackedAt).toBeNull();
    // a different incident's state row is not touched by an old event's ack
    s.insertAlertEvent(ev("b", { startedAt: 1000, target: "t" }));
    s.ackAlertEvent("b", { at: 60, by: "u", source: "web" });
    expect(s.getAlertStates().find((r) => r.target === "t")?.ackedAt).toBeNull();
  });

  it("acking a test event never touches alert_state, even with the same rule, target and start", () => {
    const s = mk();
    s.upsertAlertState({ ruleId: "r", target: "t", state: "firing", since: 1000, value: 1, lastNotifiedAt: 1000 });
    s.insertAlertEvent(ev("test-x", { ruleId: "r", target: "t", startedAt: 1000, test: true, source: "test" }));
    expect(s.ackAlertEvent("test-x", { at: 50, by: "u", source: "web" })).toMatchObject({ changed: true, event: { ackedAt: 50, test: true } });
    expect(s.getAlertStates()[0].ackedAt).toBeNull();
  });

  it("round-trips telegram message links both ways", () => {
    const s = mk();
    s.linkTelegramMessage({ chatId: "c1", messageId: 7, eventIds: ["a", "b"], sentAt: 100 });
    s.linkTelegramMessage({ chatId: "c2", messageId: 9, eventIds: ["a"], sentAt: 200 });
    s.linkTelegramMessage({ chatId: "c1", messageId: 7, eventIds: ["a"], sentAt: 100 }); // idempotent
    expect(s.telegramMessagesForEvent("a")).toEqual([
      { chatId: "c1", messageId: 7 },
      { chatId: "c2", messageId: 9 },
    ]);
    expect(s.telegramMessagesForEvent("zzz")).toEqual([]);
    expect(s.eventsForTelegramMessage("c1", 7)).toEqual(["a", "b"]);
    expect(s.eventsForTelegramMessage("c1", 8)).toEqual([]);
  });

  it("saves telegram message texts, replaces them on edit (keeping sent_at) and prunes them with the links", () => {
    const s = mk();
    const keyboard = [[{ text: "✅ Ack x", callback_data: "ack:a" }]];
    s.saveTelegramMessageText({ chatId: "c", messageId: 1, html: "🔴 <b>x</b>", keyboard, lines: { a: "🔴 <b>x</b>" }, sentAt: NOW - 400 * DAY_MS });
    s.saveTelegramMessageText({ chatId: "c", messageId: 2, html: "🟡 y", keyboard: [], lines: {}, sentAt: NOW - DAY_MS });
    expect(s.telegramMessageText("c", 1)).toEqual({ html: "🔴 <b>x</b>", keyboard, lines: { a: "🔴 <b>x</b>" } });
    expect(s.telegramMessageText("c", 3)).toBeNull();
    s.saveTelegramMessageText({ chatId: "c", messageId: 2, html: "🟠 y\nack", keyboard: [], lines: {}, sentAt: NOW });
    expect(s.telegramMessageText("c", 2)?.html).toBe("🟠 y\nack");
    s.runMaintenance(NOW);
    expect(s.telegramMessageText("c", 1)).toBeNull();
    expect(s.telegramMessageText("c", 2)).not.toBeNull(); // sent_at stayed NOW - 1 day
    expect(s.runMaintenance(NOW + 365 * DAY_MS) && s.telegramMessageText("c", 2)).toBeNull();
  });

  it("filters listAlertEvents by test", () => {
    const s = mk();
    s.insertAlertEvent(ev("real", { startedAt: 1 }));
    s.insertAlertEvent(ev("test-1", { startedAt: 2, test: true, source: "test" }));
    expect(s.getAlertEvent("test-1")?.test).toBe(true);
    expect(s.listAlertEvents({}).map((e) => e.id).sort()).toEqual(["real", "test-1"]);
    expect(s.listAlertEvents({ test: false }).map((e) => e.id)).toEqual(["real"]);
    expect(s.listAlertEvents({ test: true }).map((e) => e.id)).toEqual(["test-1"]);
  });

  it("maintenance prunes old telegram messages", () => {
    const s = mk();
    s.linkTelegramMessage({ chatId: "c", messageId: 1, eventIds: ["a"], sentAt: NOW - 400 * DAY_MS });
    s.linkTelegramMessage({ chatId: "c", messageId: 2, eventIds: ["b"], sentAt: NOW - DAY_MS });
    expect(s.runMaintenance(NOW).deletedTelegramMessages).toBe(1);
    expect(s.dbStats().rows.telegram_messages).toBe(1);
    expect(s.eventsForTelegramMessage("c", 2)).toEqual(["b"]);
  });
});
