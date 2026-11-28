import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { HttpCheck, ServicesConfig, TcpCheck } from "../config/types";
import { openStore } from "../store/store";
import type { Store } from "../store/types";
import { createCheckRunner, TLS_REFRESH_MS } from "./checks";
import { daysUntil, MAX_BODY_BYTES, readTlsCertificate, runHttpCheck, runTcpCheck, type CheckOutcome, type TlsReader } from "./probe";
import { appMetrics } from "./containers";
import type { AppEntry } from "./apps";
import type { CheckResultFeed, CheckResultFeedEntry } from "./snapshot";

// ---- real servers on ephemeral ports ----

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  while (closers.length) await closers.pop()!();
});

async function httpServer(handler: http.RequestListener) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function tcpServer() {
  const server = net.createServer((socket) => socket.on("error", () => {}));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return port;
}

async function freePort() {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

const httpCheck = (url: string, extra: Partial<HttpCheck> = {}): HttpCheck => ({ id: "home", type: "http", url, ...extra });

describe("runHttpCheck", () => {
  it("passes a 200 and records status and latency", async () => {
    const url = await httpServer((_req, res) => res.end("hello"));
    const result = await runHttpCheck(httpCheck(url));
    expect(result).toMatchObject({ ok: true, statusCode: 200, error: null });
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("applies the status range: 200-399 by default, custom ranges, and reports the failure", async () => {
    const url = await httpServer((req, res) => {
      res.statusCode = Number(req.url!.slice(1)) || 200;
      res.end();
    });
    expect((await runHttpCheck(httpCheck(`${url}/204`))).ok).toBe(true);
    expect(await runHttpCheck(httpCheck(`${url}/502`))).toMatchObject({ ok: false, statusCode: 502, error: "HTTP 502 (expected 200–399)" });
    expect(await runHttpCheck(httpCheck(`${url}/404`, { expect: { status: [200, 299] } }))).toMatchObject({ ok: false, error: "HTTP 404 (expected 200–299)" });
    expect((await runHttpCheck(httpCheck(`${url}/404`, { expect: { status: [404, 404] } }))).ok).toBe(true);
  });

  it("does not follow redirects: a 301 is judged by the expected range", async () => {
    let hits = 0;
    const url = await httpServer((req, res) => {
      hits += 1;
      if (req.url === "/old") {
        res.writeHead(301, { location: "/new" });
        res.end();
      } else res.end("new");
    });
    expect(await runHttpCheck(httpCheck(`${url}/old`))).toMatchObject({ ok: true, statusCode: 301 });
    expect(hits).toBe(1);
    expect(await runHttpCheck(httpCheck(`${url}/old`, { expect: { status: [200, 299] } }))).toMatchObject({ ok: false, statusCode: 301, error: "HTTP 301 (expected 200–299)" });
  });

  it("times out", async () => {
    const url = await httpServer(() => {});
    const result = await runHttpCheck(httpCheck(url, { timeout: "300ms" }));
    expect(result).toMatchObject({ ok: false, statusCode: null, error: "timeout after 300 ms" });
    expect((await runHttpCheck(httpCheck(url, { timeout: "1s" }))).error).toBe("timeout after 1 s");
  });

  it("flags a slow response (latency to headers) against maxResponseMs", async () => {
    const url = await httpServer((_req, res) => setTimeout(() => res.end("ok"), 120));
    const result = await runHttpCheck(httpCheck(url, { expect: { maxResponseMs: 50 } }));
    expect(result.ok).toBe(false);
    expect(result.statusCode).toBe(200);
    expect(result.error).toMatch(/^slow: \d+ ms > 50 ms$/);
    expect((await runHttpCheck(httpCheck(url, { expect: { maxResponseMs: 5000 } }))).ok).toBe(true);
  });

  it("looks for bodyContains in the first 256 KB only", async () => {
    const url = await httpServer((req, res) => {
      if (req.url === "/late") res.end(`${"a".repeat(MAX_BODY_BYTES + 10)}NEEDLE`);
      else if (req.url === "/early") res.end(`xx NEEDLE ${"a".repeat(MAX_BODY_BYTES * 2)}`);
      else res.end("nothing here");
    });
    const check = (path: string) => httpCheck(`${url}${path}`, { expect: { bodyContains: "NEEDLE" } });
    expect((await runHttpCheck(check("/early"))).ok).toBe(true);
    expect(await runHttpCheck(check("/late"))).toMatchObject({ ok: false, statusCode: 200, error: 'body does not contain "NEEDLE"' });
    expect((await runHttpCheck(check("/none"))).ok).toBe(false);
  });

  it("uses HEAD when asked", async () => {
    const methods: string[] = [];
    const url = await httpServer((req, res) => {
      methods.push(req.method!);
      res.end();
    });
    expect((await runHttpCheck(httpCheck(url, { method: "HEAD" }))).ok).toBe(true);
    expect(methods).toEqual(["HEAD"]);
  });

  it("reports a refused connection and a failed DNS lookup in plain words", async () => {
    const port = await freePort();
    expect(await runHttpCheck(httpCheck(`http://127.0.0.1:${port}/`))).toMatchObject({ ok: false, statusCode: null, error: "ECONNREFUSED" });
    const dns = await runHttpCheck(httpCheck("http://host.docker.internal.invalid/"));
    expect(dns.error).toBe("DNS lookup failed for host.docker.internal.invalid");
  });
});

describe("runTcpCheck", () => {
  it("is ok when the port accepts connections", async () => {
    const port = await tcpServer();
    const tcp: TcpCheck = { id: "port", type: "tcp", host: "127.0.0.1", port };
    const result = await runTcpCheck(tcp);
    expect(result).toMatchObject({ ok: true, statusCode: null, error: null });
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("fails on a closed port", async () => {
    const port = await freePort();
    expect(await runTcpCheck({ id: "port", type: "tcp", host: "127.0.0.1", port })).toMatchObject({ ok: false, latencyMs: null, error: "ECONNREFUSED" });
  });

  it("times out when nothing answers", async () => {
    // 192.0.2.0/24 is reserved for documentation; connecting hangs or is rejected immediately depending on the network.
    const result = await runTcpCheck({ id: "port", type: "tcp", host: "192.0.2.1", port: 81, timeout: "200ms" });
    expect(result.ok).toBe(false);
    expect(result.error).toBeTruthy();
  });
});

describe("daysUntil", () => {
  it("counts whole days, negative once expired", () => {
    const now = Date.parse("2026-11-28T12:00:00Z");
    expect(daysUntil(Date.parse("2026-12-28T12:00:00Z"), now)).toBe(30);
    expect(daysUntil(Date.parse("2026-11-29T11:00:00Z"), now)).toBe(0);
    expect(daysUntil(Date.parse("2026-11-27T11:00:00Z"), now)).toBe(-2);
  });
});

// ---- the runner, with fake timers and fake probes ----

const T0 = Date.parse("2026-11-28T12:00:00.000Z");
const ok = (latencyMs = 10): CheckOutcome => ({ ok: true, latencyMs, statusCode: 200, error: null });
const bad = (error = "HTTP 500 (expected 200–399)"): CheckOutcome => ({ ok: false, latencyMs: 5, statusCode: 500, error });

function configOf(checks: Array<HttpCheck | TcpCheck>, serviceId = "svc"): ServicesConfig {
  return { version: 2, services: [{ id: serviceId, name: "Svc", checks }] };
}

function harness(options: { runHttp?: (check: HttpCheck) => Promise<CheckOutcome>; runTcp?: (check: TcpCheck) => Promise<CheckOutcome>; store?: Store | null; random?: () => number; maxConcurrent?: number; readTls?: TlsReader } = {}) {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  const runHttp = vi.fn(options.runHttp ?? (async () => ok()));
  const runTcp = vi.fn(options.runTcp ?? (async () => ok()));
  const log = vi.fn();
  const runner = createCheckRunner({
    runHttp: runHttp as never,
    runTcp: runTcp as never,
    readTls: options.readTls,
    getStore: () => (options.store === undefined ? null : options.store),
    random: options.random ?? (() => 0.5),
    maxConcurrent: options.maxConcurrent,
    log,
  });
  return { runner, runHttp, runTcp, log };
}

describe("check runner scheduling", () => {
  it("spreads first runs over the interval, then repeats every interval", async () => {
    const randoms = [0, 0.5, 0.99];
    const { runner, runHttp } = harness({ random: () => randoms.shift() ?? 0 });
    const checks = ["a", "b", "c"].map((id) => httpCheck(`http://x/${id}`, { id, interval: "20s" }));
    runner.sync(configOf(checks));
    runner.start();
    expect(runHttp).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(runHttp.mock.calls.map(([c]) => c.id)).toEqual(["a"]); // jitter 0
    await vi.advanceTimersByTimeAsync(10_000);
    expect(runHttp.mock.calls.map(([c]) => c.id)).toEqual(["a", "b"]); // jitter 10 s
    await vi.advanceTimersByTimeAsync(10_000);
    expect(runHttp.mock.calls.map(([c]) => c.id)).toEqual(["a", "b", "c", "a"]); // c at 19.8 s, a again at 20 s
    await vi.advanceTimersByTimeAsync(20_000);
    expect(runHttp.mock.calls.filter(([c]) => c.id === "a")).toHaveLength(3);
  });

  it("never overlaps runs of the same check", async () => {
    let release!: () => void;
    let concurrent = 0;
    let maxSeen = 0;
    const { runner, runHttp } = harness({
      random: () => 0,
      runHttp: async () => {
        concurrent += 1;
        maxSeen = Math.max(maxSeen, concurrent);
        await new Promise<void>((resolve) => (release = resolve));
        concurrent -= 1;
        return ok();
      },
    });
    runner.sync(configOf([httpCheck("http://x/", { interval: "10s", timeout: "5s" })]));
    runner.start();
    await vi.advanceTimersByTimeAsync(35_000); // three intervals pass while the first run hangs
    expect(runHttp).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(1);
    // Overdue: the next run starts straight away, still one at a time.
    expect(runHttp).toHaveBeenCalledTimes(2);
    expect(maxSeen).toBe(1);
    release();
  });

  it("runs at most 4 checks at a time", async () => {
    const releases: Array<() => void> = [];
    let concurrent = 0;
    let maxSeen = 0;
    const { runner, runHttp } = harness({
      random: () => 0,
      runHttp: async () => {
        concurrent += 1;
        maxSeen = Math.max(maxSeen, concurrent);
        await new Promise<void>((resolve) => releases.push(resolve));
        concurrent -= 1;
        return ok();
      },
    });
    runner.sync(configOf(Array.from({ length: 7 }, (_, i) => httpCheck(`http://x/${i}`, { id: `c${i}`, interval: "60s" }))));
    runner.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(runHttp).toHaveBeenCalledTimes(4);
    expect(runner.status()).toMatchObject({ running: 4, queued: 3 });
    releases.splice(0).forEach((release) => release());
    await vi.advanceTimersByTimeAsync(1);
    expect(runHttp).toHaveBeenCalledTimes(7);
    releases.splice(0).forEach((release) => release());
    await vi.advanceTimersByTimeAsync(1);
    expect(maxSeen).toBe(4);
    expect(runner.status()).toMatchObject({ running: 0, queued: 0 });
  });

  it("reschedules when the config changes: added, changed and removed checks", async () => {
    const { runner, runHttp, runTcp } = harness({ random: () => 0, runHttp: async (c) => (c.url.endsWith("/bad") ? bad() : ok()) });
    const a = httpCheck("http://x/bad", { id: "a", interval: "30s" });
    const b: TcpCheck = { id: "b", type: "tcp", host: "h", port: 1, interval: "30s" };
    runner.sync(configOf([a, b]));
    runner.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(runner.feed().get("svc:a")).toMatchObject({ ok: false, consecutiveFailures: 1 });
    expect(runner.feed().has("svc:b")).toBe(true);

    // Same config again: nothing restarts.
    runner.sync(configOf([a, b]));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(runHttp).toHaveBeenCalledTimes(1);

    // a changes (state resets), b is removed (state dropped), c is added (jittered within 5 s).
    const c = httpCheck("http://x/c", { id: "c", interval: "30s" });
    runner.sync(configOf([{ ...a, url: "http://x/good" }, c]));
    expect(runner.feed().has("svc:a")).toBe(false);
    expect(runner.feed().has("svc:b")).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(runHttp).toHaveBeenCalledTimes(3);
    expect(runner.feed().get("svc:a")).toMatchObject({ ok: true, consecutiveFailures: 0 });
    expect([...runner.feed().keys()].sort()).toEqual(["svc:a", "svc:c"]);
    expect(runner.status().checks).toBe(2);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(runTcp).toHaveBeenCalledTimes(1); // b never ran again
    runner.sync({ version: 2, services: [] });
    expect(runner.status().checks).toBe(0);
    expect(runner.feed().size).toBe(0);
    const calls = runHttp.mock.calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(runHttp).toHaveBeenCalledTimes(calls);
  });

  it("drops the result of a run that finished after its check was removed", async () => {
    let release!: () => void;
    const { runner } = harness({ random: () => 0, runHttp: () => new Promise<CheckOutcome>((resolve) => (release = () => resolve(ok()))) });
    runner.sync(configOf([httpCheck("http://x/", { interval: "30s" })]));
    runner.start();
    await vi.advanceTimersByTimeAsync(1);
    runner.sync({ version: 2, services: [] });
    release();
    await vi.advanceTimersByTimeAsync(1);
    expect(runner.feed().size).toBe(0);
  });

  it("stop() cancels pending runs", async () => {
    const { runner, runHttp } = harness({ random: () => 0.5 });
    runner.sync(configOf([httpCheck("http://x/", { interval: "30s" })]));
    runner.start();
    runner.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runHttp).not.toHaveBeenCalled();
  });
});

describe("check runner results", () => {
  it("counts consecutive failures, resets on success, and shapes the feed like CheckResultFeed", async () => {
    const outcomes = [bad(), bad("timeout after 5 s"), ok(42), bad()];
    const { runner } = harness({ runHttp: async () => outcomes.shift()! });
    runner.sync(configOf([httpCheck("http://x/", { interval: "10s" })]));
    const seen: CheckResultFeedEntry[] = [];
    for (let i = 0; i < 4; i += 1) {
      await runner.runNow("svc", "home");
      seen.push(runner.feed().get("svc:home")!);
    }
    expect(seen.map((e) => [e.ok, e.consecutiveFailures])).toEqual([[false, 1], [false, 2], [true, 0], [false, 1]]);
    const feed: CheckResultFeed = runner.feed();
    expect(feed.get("svc:home")).toEqual({ serviceId: "svc", checkId: "home", at: T0, ok: false, latencyMs: 5, statusCode: 500, error: "HTTP 500 (expected 200–399)", consecutiveFailures: 1 });
    expect(seen[2]).toMatchObject({ latencyMs: 42, statusCode: 200, error: null });
  });

  it("a probe that throws counts as a failure", async () => {
    const { runner } = harness({ runHttp: async () => { throw new Error("boom"); } });
    runner.sync(configOf([httpCheck("http://x/")]));
    await runner.runNow("svc", "home");
    expect(runner.feed().get("svc:home")).toMatchObject({ ok: false, error: "boom", consecutiveFailures: 1 });
  });

  it("writes every result to the store, and tolerates a missing or closed store", async () => {
    const store = openStore(":memory:");
    const { runner } = harness({ store, runHttp: async () => bad() });
    runner.sync(configOf([httpCheck("http://x/")]));
    await runner.runNow("svc", "home");
    await runner.runNow("svc", "home");
    expect(store.queryLatestCheckResults("svc")).toMatchObject([{ checkId: "home", ok: false, statusCode: 500, error: "HTTP 500 (expected 200–399)" }]);
    store.close();
    await runner.runNow("svc", "home"); // closed: logged, not thrown
    expect(runner.feed().get("svc:home")?.consecutiveFailures).toBe(3);
    expect(runner.status().pendingWrites).toBe(0);

    const none = harness({ store: null });
    none.runner.sync(configOf([httpCheck("http://x/")]));
    await none.runner.runNow("svc", "home");
    expect(none.runner.status().pendingWrites).toBe(1); // waits for the store
  });
});

describe("check runner with very long intervals", () => {
  it("does not hammer a check whose interval overflows setTimeout (over ~24.8 days)", async () => {
    const runHttp = vi.fn(async () => ok());
    const runner = createCheckRunner({ runHttp: runHttp as never, random: () => 0, log: () => {} });
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    runner.sync(configOf([httpCheck("http://x/", { interval: "1000h" })]));
    runner.start();
    await new Promise((resolve) => setTimeout(resolve, 100));
    runner.stop();
    warn.mockRestore();
    expect(runHttp.mock.calls.length).toBeLessThanOrEqual(1);
  });
});

describe("check runner failure streaks across restarts and edits", () => {
  it("a restarted runner continues a current failure streak from obsy.db, but not a stale one", async () => {
    const store = openStore(":memory:");
    const first = harness({ store, runHttp: async () => bad() });
    first.runner.sync(configOf([httpCheck("http://x/", { interval: "60s" })]));
    await first.runner.runNow("svc", "home");
    await first.runner.runNow("svc", "home");
    expect(first.runner.feed().get("svc:home")?.consecutiveFailures).toBe(2);

    // Obsy restarts a minute later: the check still fails, so the streak goes on (3), and Service down stays firing.
    vi.setSystemTime(T0 + 60_000);
    const second = createCheckRunner({ runHttp: (async () => bad()) as never, getStore: () => store, log: () => {} });
    second.sync(configOf([httpCheck("http://x/", { interval: "60s" })]));
    await second.runNow("svc", "home");
    expect(second.feed().get("svc:home")?.consecutiveFailures).toBe(3);

    // A streak that ended long ago (Obsy was off for an hour) starts again from 1.
    vi.setSystemTime(T0 + 60 * 60_000);
    const third = createCheckRunner({ runHttp: (async () => bad()) as never, getStore: () => store, log: () => {} });
    third.sync(configOf([httpCheck("http://x/", { interval: "60s" })]));
    await third.runNow("svc", "home");
    expect(third.feed().get("svc:home")?.consecutiveFailures).toBe(1);

    // An ok row ends the streak.
    store.insertCheckResult({ ts: T0 + 60 * 60_000 + 1, serviceId: "svc", checkId: "home", ok: true, latencyMs: 1 });
    vi.setSystemTime(T0 + 61 * 60_000);
    const fourth = createCheckRunner({ runHttp: (async () => bad()) as never, getStore: () => store, log: () => {} });
    fourth.sync(configOf([httpCheck("http://x/", { interval: "60s" })]));
    await fourth.runNow("svc", "home");
    expect(fourth.feed().get("svc:home")?.consecutiveFailures).toBe(1);
    store.close();
  });

  it("editing a failing check keeps its streak", async () => {
    const { runner } = harness({ runHttp: async () => bad() });
    runner.sync(configOf([httpCheck("http://x/", { interval: "60s" })]));
    await runner.runNow("svc", "home");
    await runner.runNow("svc", "home");
    runner.sync(configOf([httpCheck("http://x/", { interval: "30s", timeout: "3s" })]));
    await runner.runNow("svc", "home");
    expect(runner.feed().get("svc:home")?.consecutiveFailures).toBe(3);
  });
});

describe("TLS expiry", () => {
  const day = 86_400_000;

  it("reads the certificate of an https check once per 6 h per host and reports days left", async () => {
    const readTls = vi.fn(async () => ({ validTo: T0 + 30 * day + 3_600_000, error: null }));
    const { runner } = harness({ readTls });
    runner.sync(configOf([httpCheck("https://example.test/", { id: "a" }), httpCheck("https://example.test/other", { id: "b" }), httpCheck("http://plain.test/", { id: "c" })]));
    await runner.runNow("svc", "a");
    await runner.runNow("svc", "b");
    await runner.runNow("svc", "c");
    expect(readTls).toHaveBeenCalledTimes(1);
    expect(readTls).toHaveBeenCalledWith("example.test", 443, expect.any(Number));
    expect(runner.feed().get("svc:a")?.tlsDaysLeft).toBe(30);
    expect(runner.feed().get("svc:b")?.tlsDaysLeft).toBe(30);
    expect(runner.feed().get("svc:c")?.tlsDaysLeft).toBeUndefined();

    vi.setSystemTime(T0 + 3 * 3_600_000);
    await runner.runNow("svc", "a");
    expect(readTls).toHaveBeenCalledTimes(1);
    expect(runner.feed().get("svc:a")?.tlsDaysLeft).toBe(29); // recomputed from the cached date
    vi.setSystemTime(T0 + TLS_REFRESH_MS + 1);
    await runner.runNow("svc", "a");
    expect(readTls).toHaveBeenCalledTimes(2);
  });

  it("an unreadable certificate leaves tlsDaysLeft out and retries on the next run", async () => {
    const readTls = vi.fn(async () => ({ validTo: null, error: "TLS timeout after 5 s" }));
    const { runner } = harness({ readTls });
    runner.sync(configOf([httpCheck("https://example.test/")]));
    await runner.runNow("svc", "home");
    await runner.runNow("svc", "home");
    expect(readTls).toHaveBeenCalledTimes(2);
    expect(runner.feed().get("svc:home")).toMatchObject({ ok: true });
    expect(runner.feed().get("svc:home")?.tlsDaysLeft).toBeUndefined();
  });
});

describe("container status from check results", () => {
  const app: AppEntry = { id: "svc", name: "Svc", container: "svc-web", serviceId: "svc", role: "web", primary: true, healthCheck: httpCheck("http://x/") };
  const inspected = { State: { Running: true }, RestartCount: 0 };
  it("is degraded when the latest check failed, live when it passed or none exists", () => {
    expect(appMetrics(app, inspected, undefined, false, T0).status).toBe("degraded");
    expect(appMetrics(app, inspected, undefined, true, T0).status).toBe("live");
    expect(appMetrics(app, inspected, undefined, undefined, T0).status).toBe("live");
    expect(appMetrics(app, { State: { Running: false } }, undefined, false, T0).status).toBe("offline");
  });
  it("is degraded while Docker reports the container unhealthy, even when the check passes; starting is not unhealthy", () => {
    expect(appMetrics(app, { State: { Running: true, Health: { Status: "unhealthy" } } }, undefined, true, T0).status).toBe("degraded");
    expect(appMetrics(app, { State: { Running: true, Health: { Status: "unhealthy" } } }, undefined, undefined, T0).status).toBe("degraded");
    expect(appMetrics(app, { State: { Running: true, Health: { Status: "starting" } } }, undefined, undefined, T0).status).toBe("live");
  });
});

// ---- TLS against a real self-signed server ----

describe("readTlsCertificate", () => {
  it("reads expiry and flags an untrusted certificate", async () => {
    let pems: { key: string; cert: string } | null = null;
    try {
      pems = selfSigned();
    } catch {
      pems = null;
    }
    if (!pems) return; // cannot build a certificate without openssl: the date math is covered above
    const server = tls.createServer({ key: pems.key, cert: pems.cert }, (socket) => socket.on("error", () => {}).end());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;
    const reading = await readTlsCertificate("127.0.0.1", port, 3000);
    expect(reading.validTo).not.toBeNull();
    const days = daysUntil(reading.validTo!, Date.now());
    expect(days).toBeGreaterThanOrEqual(28);
    expect(days).toBeLessThanOrEqual(30);
    expect(reading.error).toMatch(/invalid certificate/);
  });
});

function selfSigned(): { key: string; cert: string } {
  // node:crypto cannot make an X.509 certificate; the openssl binary can, and is present where this repo's tests run.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "obsy-tls-"));
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", `${dir}/k.pem`, "-out", `${dir}/c.pem`, "-days", "30", "-subj", "/CN=127.0.0.1"], { stdio: "ignore" });
    return { key: fs.readFileSync(`${dir}/k.pem`, "utf8"), cert: fs.readFileSync(`${dir}/c.pem`, "utf8") };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
