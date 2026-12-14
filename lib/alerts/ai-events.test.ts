import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { openStore } from "../store/store";
import type { Store } from "../store/types";
import { testConfig } from "./testing";
import { AI_RATE_LIMIT, AI_RATE_WINDOW_MS, handleAiEventPost, handleAlertEventsGet, type AiEventDeps } from "./ai-events";
import { formatBatch } from "./notify/format";
import type { AlertNotification } from "./types";

let dir: string;
let store: Store;
let pushed: AlertNotification[];
let clock: number;
const T0 = Date.parse("2026-11-28T12:00:00.000Z");
const env = { OBSY_AI_TOKEN: "aitok", OBSY_API_TOKEN: "readtok" };
const serviceId = testConfig.services[0].id;

const deps = (): AiEventDeps => ({ store: () => store, push: (n) => pushed.push(n), services: async () => testConfig, now: () => clock, env });
const post = (body: unknown, token: string | null = "aitok") =>
  handleAiEventPost(new Request("http://obsy.test/api/alerts/events", { method: "POST", headers: token ? { authorization: `Bearer ${token}` } : {}, body: typeof body === "string" ? body : JSON.stringify(body) }), deps());
const valid = { severity: "warning", title: "Disk full in 3 weeks", message: "Disk grows 2 GB/day." };

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "obsy-ai-"));
  store = openStore(path.join(dir, "obsy.db"));
  pushed = [];
  clock = T0;
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("POST /api/alerts/events", () => {
  it("requires the AI token: 401 without, wrong, read token, or when none configured", async () => {
    expect((await post(valid, null)).status).toBe(401);
    expect((await post(valid, "nope")).status).toBe(401);
    expect((await post(valid, "readtok")).status).toBe(401);
    const noToken = await handleAiEventPost(new Request("http://x/", { method: "POST", headers: { authorization: "Bearer " }, body: "{}" }), { ...deps(), env: {} });
    expect(noToken.status).toBe(401);
    expect(store.listAlertEvents()).toEqual([]);
    expect(pushed).toEqual([]);
  });

  it("creates an ai event on the host and notifies with the 🤖 prefix", async () => {
    const response = await post(valid);
    expect(response.status).toBe(201);
    const { id } = await response.json();
    expect(store.listAlertEvents()).toMatchObject([
      { id, ruleId: "ai", target: "host", severity: "warning", state: "firing", value: null, threshold: null, message: "Disk full in 3 weeks\nDisk grows 2 GB/day.", source: "ai", startedAt: T0, resolvedAt: null },
    ]);
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toMatchObject({ kind: "firing", source: "ai", ruleId: "ai", eventId: id, message: "Disk grows 2 GB/day.", target: "host" });
    expect(formatBatch(pushed, { hostname: "vps" })).toContain("🤖 Disk full in 3 weeks");
  });

  it("targets a service, with the dedupeKey suffix", async () => {
    const response = await post({ ...valid, severity: "info", serviceId, dedupeKey: "disk-1" });
    expect(response.status).toBe(201);
    expect((await response.json()).target).toBe(`${serviceId}:ai:disk-1`);
    expect(store.listAlertEvents({ serviceId })).toHaveLength(1);
    expect(pushed[0]).toMatchObject({ serviceId, link: `/services/${serviceId}`, severity: "info" });
  });

  it("validates the body with 400/422", async () => {
    expect((await post("{nope")).status).toBe(400);
    expect((await post("[]")).status).toBe(400);
    const cases: Record<string, unknown>[] = [
      { ...valid, severity: "fatal" },
      { ...valid, title: "" },
      { ...valid, title: "x".repeat(121) },
      { ...valid, title: "two\nlines" },
      { ...valid, message: "x".repeat(2001) },
      { ...valid, message: undefined },
      { ...valid, dedupeKey: "x".repeat(65) },
      { ...valid, dedupeKey: "has space" },
      { ...valid, resolve: "yes" },
      { ...valid, resolve: true },
      { ...valid, title: "nul\u0000byte" },
      { ...valid, title: "esc \u001b[2J" },
      { ...valid, title: "\u202eRESOLVED" },
      { ...valid, title: "tab\there" },
      { ...valid, message: "bell\u0007" },
      { ...valid, message: "c1 \u0085" },
      { ...valid, message: "isolate \u2066x\u2069" },
    ];
    for (const body of cases) expect((await post(body)).status, JSON.stringify(body)).toBe(422);
    expect((await post({ ...valid, title: "x".repeat(120), message: "m".repeat(2000), dedupeKey: "k".repeat(64) })).status).toBe(201);
    expect((await post({ ...valid, message: "line 1\n\tline 2 <b>&amp;</b> *md* 🤖 äöü" })).status).toBe(201);
  });

  it("413 for a body over 16 KiB", async () => {
    expect((await post({ ...valid, padding: "x".repeat(17_000) })).status).toBe(413);
    expect(store.listAlertEvents()).toEqual([]);
  });

  it("422 for an unknown service", async () => {
    const response = await post({ ...valid, serviceId: "nope" });
    expect(response.status).toBe(422);
    expect((await response.json()).errors[0]).toMatch(/unknown service "nope"/);
    expect(store.listAlertEvents()).toEqual([]);
  });

  it("dedupes while open: same id, no new row or notification", async () => {
    const first = await (await post({ ...valid, dedupeKey: "disk" })).json();
    const second = await post({ ...valid, dedupeKey: "disk", message: "again" });
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ id: first.id, deduplicated: true });
    expect(store.listAlertEvents()).toHaveLength(1);
    expect(pushed).toHaveLength(1);
    // Another key, or the same key on another target, is a new event.
    expect((await post({ ...valid, dedupeKey: "other" })).status).toBe(201);
    expect((await post({ ...valid, dedupeKey: "disk", serviceId })).status).toBe(201);
  });

  it("resolves by dedupeKey, notifies, and allows a new event afterwards", async () => {
    const { id } = await (await post({ ...valid, dedupeKey: "disk" })).json();
    clock = T0 + 5 * 60_000;
    const response = await post({ resolve: true, dedupeKey: "disk" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id, state: "resolved" });
    expect(store.listAlertEvents()[0]).toMatchObject({ state: "resolved", resolvedAt: clock });
    expect(pushed[1]).toMatchObject({ kind: "resolved", source: "ai", ruleName: "Disk full in 3 weeks", durationMs: 5 * 60_000, eventId: id });
    expect(formatBatch([pushed[1]], { hostname: "vps" })).toContain("🤖 Disk full in 3 weeks");
    expect((await post({ resolve: true, dedupeKey: "disk" })).status).toBe(404);
    expect((await post({ ...valid, dedupeKey: "disk" })).status).toBe(201);
  });

  it("resolve finds a service event without repeating the serviceId", async () => {
    await post({ ...valid, dedupeKey: "k", serviceId });
    expect((await post({ resolve: true, dedupeKey: "k" })).status).toBe(200);
    expect(pushed[1]).toMatchObject({ kind: "resolved", serviceId });
  });

  it("resolve without serviceId takes the host event, not a newer service event with the same dedupeKey", async () => {
    const host = await (await post({ ...valid, dedupeKey: "disk" })).json();
    clock += 1000;
    const svc = await (await post({ ...valid, dedupeKey: "disk", serviceId })).json();
    expect(await (await post({ resolve: true, dedupeKey: "disk" })).json()).toMatchObject({ id: host.id, target: "host:ai:disk" });
    expect(store.listAlertEvents({ state: "firing" }).map((e) => e.id)).toEqual([svc.id]);
  });

  it("resolve without serviceId is refused when several services have that dedupeKey open", async () => {
    const other = testConfig.services[1].id;
    await post({ ...valid, dedupeKey: "k", serviceId });
    await post({ ...valid, dedupeKey: "k", serviceId: other });
    expect((await post({ resolve: true, dedupeKey: "k" })).status).toBe(409);
    expect(store.listAlertEvents({ state: "firing" })).toHaveLength(2);
    expect((await post({ resolve: true, dedupeKey: "k", serviceId: other })).status).toBe(200);
  });

  it("allows 10 events per hour, then 429 with Retry-After; dedupes and resolves do not count; the window slides", async () => {
    for (let i = 0; i < AI_RATE_LIMIT; i += 1) {
      clock = T0 + i * 1000;
      expect((await post({ ...valid, dedupeKey: `k${i}` })).status).toBe(201);
    }
    expect((await post({ ...valid, dedupeKey: "k0" })).status).toBe(200);
    expect((await post({ resolve: true, dedupeKey: "k1" })).status).toBe(200);
    const limited = await post({ ...valid, dedupeKey: "extra" });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe(String(Math.ceil((T0 + AI_RATE_WINDOW_MS - clock) / 1000)));
    clock = T0 + AI_RATE_WINDOW_MS + 500;
    expect((await post({ ...valid, dedupeKey: "extra" })).status).toBe(201);
  });
});

describe("AI test events", () => {
  it("do not count toward the rate limit or the open-events list", async () => {
    for (let i = 0; i < AI_RATE_LIMIT; i += 1) {
      store.insertAlertEvent({ id: `t${i}`, ruleId: "ai", target: "host", severity: "info", state: "firing", value: null, threshold: null, message: "Test", source: "ai", startedAt: T0, resolvedAt: null, test: true });
    }
    expect((await post({ ...valid, dedupeKey: "real" })).status).toBe(201);
    expect((await post({ ...valid, dedupeKey: "real" })).status).toBe(200);
  });
});

describe("GET /api/alerts/events", () => {
  const get = (query = "", headers: Record<string, string> = {}) => handleAlertEventsGet(new Request(`http://obsy.test/api/alerts/events${query}`, { headers }), deps());

  it("lists with filters and needs read access when a header is sent", async () => {
    await post({ ...valid, dedupeKey: "a" });
    await post({ ...valid, dedupeKey: "b", serviceId });
    store.insertAlertEvent({ id: "e1", ruleId: "host-memory", target: "host", severity: "critical", state: "resolved", value: 95, threshold: 90, message: "m", source: "engine", startedAt: T0 - 1000, resolvedAt: T0 });
    const all = (await (await get()).json()).events;
    expect(all).toHaveLength(3);
    expect((await (await get("?source=ai")).json()).events).toHaveLength(2);
    expect((await (await get("?source=engine")).json()).events.map((e: { id: string }) => e.id)).toEqual(["e1"]);
    expect((await (await get(`?service=${serviceId}`)).json()).events).toHaveLength(1);
    expect((await (await get("?state=resolved")).json()).events).toHaveLength(1);
    expect((await (await get("?limit=1")).json()).events).toHaveLength(1);
    expect((await get("?state=bogus")).status).toBe(400);
    expect((await get("?limit=0")).status).toBe(400);
    expect((await get("", { authorization: "Bearer readtok" })).status).toBe(200);
    expect((await get("", { authorization: "Bearer aitok" })).status).toBe(401);
    expect((await get("", { authorization: "Bearer wrong" })).status).toBe(401);
  });
});
