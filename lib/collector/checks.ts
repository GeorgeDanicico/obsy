// The checks job: every configured HTTP/TCP check runs on its own interval, writes each result to obsy.db and
// keeps the latest one in memory (the `CheckResultFeed` the alert engine and the container status read).

import { checkIntervalMs, type Check, type ServicesConfig } from "../config/types";
import type { Store } from "../store/types";
import { daysUntil, readTlsCertificate, runHttpCheck, runTcpCheck, type CheckOutcome, type TlsReader } from "./probe";
import type { CheckResultFeed, CheckResultFeedEntry } from "./snapshot";

export const MAX_CONCURRENT_CHECKS = 4;
/** The TLS certificate of a host is read at most this often. */
export const TLS_REFRESH_MS = 6 * 60 * 60_000;
/** A check added while the runner is already going first runs within this long. */
export const ADDED_CHECK_JITTER_MS = 5_000;
const PENDING_WRITES_MAX = 500;
const MAX_TIMER_MS = 2 ** 31 - 1;
/** How far back a restarted runner looks in obsy.db to pick up a failure streak (see `seedStreak`). */
const STREAK_LOOKBACK_MS = 24 * 60 * 60_000;
const STREAK_MAX_ROWS = 1000;

export type RunnerTimers = {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
};

const defaultTimers: RunnerTimers = {
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms);
    handle.unref?.();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export type CheckRunnerDeps = {
  now?: () => number;
  timers?: RunnerTimers;
  /** 0 to 1; spreads the first runs. */
  random?: () => number;
  /** The store to write results to; null while it can't be opened (results wait in a small buffer). */
  getStore?: () => Store | null;
  log?: (message: string) => void;
  maxConcurrent?: number;
  runHttp?: typeof runHttpCheck;
  runTcp?: typeof runTcpCheck;
  readTls?: TlsReader;
};

type Entry = {
  key: string;
  serviceId: string;
  check: Check;
  signature: string;
  intervalMs: number;
  handle: unknown;
  running: boolean;
  removed: boolean;
  consecutiveFailures: number;
  /** False until the failure streak was picked up from obsy.db (or found not to be needed). */
  seeded: boolean;
  result?: CheckResultFeedEntry;
};

export type CheckRunnerStatus = { started: boolean; checks: number; running: number; queued: number; pendingWrites: number };

export const checkFeedKey = (serviceId: string, checkId: string) => `${serviceId}:${checkId}`;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300);

export function createCheckRunner(deps: CheckRunnerDeps = {}) {
  const now = deps.now ?? Date.now;
  const timers = deps.timers ?? defaultTimers;
  const random = deps.random ?? Math.random;
  const log = deps.log ?? ((message: string) => console.error(`[obsy] ${message}`));
  const getStore = deps.getStore ?? (() => null);
  const maxConcurrent = deps.maxConcurrent ?? MAX_CONCURRENT_CHECKS;
  const runHttp = deps.runHttp ?? runHttpCheck;
  const runTcp = deps.runTcp ?? runTcpCheck;
  const readTls = deps.readTls ?? readTlsCertificate;

  const entries = new Map<string, Entry>();
  const tlsCache = new Map<string, { at: number; validTo: number | null }>();
  const tlsInFlight = new Map<string, Promise<number | null>>();
  const pending: Parameters<Store["insertCheckResult"]>[0][] = [];
  const waiting: Array<() => void> = [];
  let active = 0;
  let started = false;
  let signature = "";
  let writeErrorLoggedAt: number | null = null;

  const logThrottled = (message: string) => {
    const at = now();
    if (writeErrorLoggedAt === null || at - writeErrorLoggedAt >= 60_000) {
      writeErrorLoggedAt = at;
      log(message);
    }
  };

  async function acquire() {
    if (active < maxConcurrent) {
      active += 1;
      return;
    }
    await new Promise<void>((resolve) => waiting.push(resolve));
  }

  function release() {
    const next = waiting.shift();
    if (next) next(); // the slot passes straight on
    else active -= 1;
  }

  function flushWrites() {
    if (!pending.length) return;
    const store = getStore();
    if (!store) return;
    try {
      while (pending.length) {
        store.insertCheckResult(pending[0]);
        pending.shift();
      }
    } catch (error) {
      // A closed or failing store: drop what can't be written rather than grow without bound.
      pending.length = 0;
      logThrottled(`could not write check results: ${messageOf(error)}`);
    }
  }

  /**
   * The failure streak stored before this process started, so a restart does not reset it: a still-failing check
   * would otherwise read "1 failure" (not above the Service down threshold) and resolve, then re-fire, the alert
   * the engine restored from alert_state. Only a streak that is still current counts (latest row within two intervals).
   */
  function seedStreak(entry: Entry, at: number): number {
    const store = getStore();
    if (!store) return 0;
    try {
      const rows = store.queryRecentCheckOutcomes({ serviceId: entry.serviceId, checkId: entry.check.id, since: at - STREAK_LOOKBACK_MS, limit: STREAK_MAX_ROWS });
      if (!rows.length || at - rows[0].ts > 2 * entry.intervalMs + 60_000) return 0;
      const okIndex = rows.findIndex((row) => row.ok);
      return okIndex < 0 ? rows.length : okIndex;
    } catch {
      return 0;
    }
  }

  function record(entry: Entry, at: number, outcome: CheckOutcome, tlsDaysLeft: number | null) {
    if (!entry.seeded) {
      entry.seeded = true;
      if (!outcome.ok) entry.consecutiveFailures = seedStreak(entry, at);
    }
    entry.consecutiveFailures = outcome.ok ? 0 : entry.consecutiveFailures + 1;
    entry.result = {
      serviceId: entry.serviceId,
      checkId: entry.check.id,
      at,
      ok: outcome.ok,
      latencyMs: outcome.latencyMs,
      statusCode: outcome.statusCode,
      error: outcome.error,
      consecutiveFailures: entry.consecutiveFailures,
      ...(tlsDaysLeft !== null ? { tlsDaysLeft } : {}),
    };
    pending.push({ ts: at, serviceId: entry.serviceId, checkId: entry.check.id, ok: outcome.ok, latencyMs: outcome.latencyMs, statusCode: outcome.statusCode, error: outcome.error });
    if (pending.length > PENDING_WRITES_MAX) pending.splice(0, pending.length - PENDING_WRITES_MAX);
    flushWrites();
  }

  /** The certificate expiry of the host, read at most every 6 h (concurrent runs share one read). */
  async function certificateExpiry(url: URL, timeoutMs: number): Promise<number | null> {
    const port = Number(url.port) || 443;
    const key = `${url.hostname}:${port}`;
    const cached = tlsCache.get(key);
    if (cached && now() - cached.at < TLS_REFRESH_MS) return cached.validTo;
    let reading = tlsInFlight.get(key);
    if (!reading) {
      reading = readTls(url.hostname, port, timeoutMs)
        .then((result) => result.validTo)
        .catch(() => null)
        .then((validTo) => {
          // A failed read is retried at the next run unless an older date is known.
          if (validTo !== null) tlsCache.set(key, { at: now(), validTo });
          return validTo ?? cached?.validTo ?? null;
        })
        .finally(() => tlsInFlight.delete(key));
      tlsInFlight.set(key, reading);
    }
    return reading;
  }

  async function execute(entry: Entry) {
    const check = entry.check;
    let outcome: CheckOutcome;
    let tlsDaysLeft: number | null = null;
    try {
      if (check.type === "http") {
        let url: URL | null = null;
        try {
          url = new URL(check.url);
        } catch {
          // runHttp reports the bad URL.
        }
        const timeoutMs = Math.max(1000, Math.min(10_000, checkIntervalMs(check)));
        const tlsRead = url?.protocol === "https:" ? certificateExpiry(url, timeoutMs).catch(() => null) : Promise.resolve(null);
        const [http, validTo] = await Promise.all([runHttp(check), tlsRead]);
        outcome = http;
        if (validTo !== null) tlsDaysLeft = daysUntil(validTo, now());
      } else {
        outcome = await runTcp(check);
      }
    } catch (error) {
      outcome = { ok: false, latencyMs: null, statusCode: null, error: messageOf(error) };
    }
    if (entry.removed) return;
    record(entry, now(), outcome, tlsDaysLeft);
  }

  async function runEntry(entry: Entry) {
    if (entry.removed || entry.running) return;
    entry.running = true;
    const startedAt = now();
    try {
      await acquire();
      try {
        if (!entry.removed) await execute(entry);
      } finally {
        release();
      }
    } finally {
      entry.running = false;
    }
    if (started && !entry.removed) schedule(entry, Math.max(0, startedAt + entry.intervalMs - now()));
  }

  function schedule(entry: Entry, delayMs: number) {
    if (entry.handle !== undefined) timers.clearTimeout(entry.handle);
    // setTimeout fires after 1 ms for anything above 2^31-1 ms (~24.8 days): wait in steps instead.
    const step = Math.min(delayMs, MAX_TIMER_MS);
    entry.handle = timers.setTimeout(() => {
      entry.handle = undefined;
      if (step < delayMs) {
        if (started && !entry.removed) schedule(entry, delayMs - step);
        return;
      }
      void runEntry(entry);
    }, step);
  }

  function drop(entry: Entry) {
    entry.removed = true;
    if (entry.handle !== undefined) timers.clearTimeout(entry.handle);
    entry.handle = undefined;
    entries.delete(entry.key);
  }

  function activeTlsKeys(): Set<string> {
    const keys = new Set<string>();
    for (const entry of entries.values()) {
      if (entry.check.type !== "http") continue;
      try {
        const url = new URL(entry.check.url);
        if (url.protocol === "https:") keys.add(`${url.hostname}:${Number(url.port) || 443}`);
      } catch {
        // ignore
      }
    }
    return keys;
  }

  const api = {
    /** Makes the running checks match the config: new ones start, changed ones restart, removed ones lose their state. */
    sync(config: ServicesConfig) {
      const wanted = new Map<string, { serviceId: string; check: Check }>();
      for (const service of config.services) for (const check of service.checks ?? []) wanted.set(checkFeedKey(service.id, check.id), { serviceId: service.id, check });
      const nextSignature = JSON.stringify([...wanted].map(([key, { check }]) => [key, check]));
      if (nextSignature === signature) return;
      signature = nextSignature;

      for (const entry of [...entries.values()]) if (!wanted.has(entry.key)) drop(entry);
      for (const [key, { serviceId, check }] of wanted) {
        const checkSignature = JSON.stringify(check);
        const existing = entries.get(key);
        if (existing && existing.signature === checkSignature) continue;
        // An edited check keeps its failure streak, so editing a failing check does not resolve and re-fire its alert.
        const carried = existing ? { consecutiveFailures: existing.consecutiveFailures, seeded: existing.seeded } : { consecutiveFailures: 0, seeded: false };
        if (existing) drop(existing);
        let intervalMs: number;
        try {
          intervalMs = checkIntervalMs(check);
        } catch (error) {
          log(`check ${key} skipped: ${messageOf(error)}`);
          continue;
        }
        const entry: Entry = { key, serviceId, check, signature: checkSignature, intervalMs, handle: undefined, running: false, removed: false, ...carried };
        entries.set(key, entry);
        if (started) schedule(entry, Math.floor(random() * Math.min(intervalMs, ADDED_CHECK_JITTER_MS)));
      }
      // Forget certificate dates of hosts nothing checks any more.
      const keep = activeTlsKeys();
      for (const key of tlsCache.keys()) if (!keep.has(key)) tlsCache.delete(key);
    },

    /** Schedules every known check; the first runs are spread at random over each check's interval. */
    start() {
      if (started) return;
      started = true;
      for (const entry of entries.values()) schedule(entry, Math.floor(random() * entry.intervalMs));
    },

    stop() {
      started = false;
      for (const entry of entries.values()) {
        if (entry.handle !== undefined) timers.clearTimeout(entry.handle);
        entry.handle = undefined;
      }
    },

    /** Latest result per check, keyed `<serviceId>:<checkId>`. A fresh map each call. */
    feed(): CheckResultFeed {
      const feed = new Map<string, CheckResultFeedEntry>();
      for (const entry of entries.values()) if (entry.result) feed.set(entry.key, entry.result);
      return feed;
    },

    /** Runs one check now (tests, diagnostics); resolves when it has finished. */
    async runNow(serviceId: string, checkId: string) {
      const entry = entries.get(checkFeedKey(serviceId, checkId));
      if (entry) await runEntry(entry);
    },

    status(): CheckRunnerStatus {
      return { started, checks: entries.size, running: active, queued: waiting.length, pendingWrites: pending.length };
    },
  };
  return api;
}

export type CheckRunner = ReturnType<typeof createCheckRunner>;
