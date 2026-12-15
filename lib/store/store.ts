import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";

import {
  ALL_TABLES,
  CONTAINER,
  DAY_MS,
  DESCS,
  HOST,
  HOUR_MS,
  MIGRATIONS,
  RETENTION,
  SERVICE_METRICS,
  type Desc,
} from "./schema";
import type {
  AlertEvent,
  AlertStateRow,
  CheckHistoryPoint,
  CheckResultRow,
  DbStats,
  HistoryPoint,
  HistoryRange,
  MaintenanceResult,
  Store,
  Uptime,
  UptimeDay,
} from "./types";

type Row = Record<string, unknown>;
type Param = string | number | bigint | null;

export function defaultDbPath(): string {
  return path.join(process.env.OBSY_CONFIG_DIR ?? path.join(os.homedir(), ".config/obsy"), "obsy.db");
}

/**
 * Loaded through process.getBuiltinModule so bundlers (Next.js/webpack/turbopack) and vite-node never try
 * to resolve the experimental `node:sqlite` specifier.
 */
function loadSqlite(): typeof import("node:sqlite") {
  const mod = process.getBuiltinModule?.("node:sqlite") as typeof import("node:sqlite") | undefined;
  if (!mod) throw new Error("node:sqlite is not available (Node >= 22.5 required)");
  return mod;
}

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const n0 = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));
const nz = (v: number | null | undefined): number | null =>
  v === null || v === undefined || !Number.isFinite(v) ? null : v;
const hourFloor = (ts: number) => Math.floor(ts / HOUR_MS) * HOUR_MS;

function percent(ok: number, total: number): number | null {
  return total > 0 ? (ok / total) * 100 : null;
}

export function openStore(filePath: string = defaultDbPath()): Store {
  const inMemory = filePath === ":memory:";
  if (!inMemory) fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const { DatabaseSync: Db } = loadSqlite();
  const db: DatabaseSync = new Db(filePath);
  try {
    return createStore(db, filePath, inMemory);
  } catch (error) {
    // A corrupt file or a failed migration: close it, or every retry (collector: every 5 minutes) leaks a handle.
    try {
      db.close();
    } catch {
      /* ignore */
    }
    throw error;
  }
}

function createStore(db: DatabaseSync, filePath: string, inMemory: boolean): Store {
  db.exec("PRAGMA busy_timeout = 3000");
  if (!inMemory) db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA foreign_keys = ON");

  const cache = new Map<string, StatementSync>();
  const stmt = (sql: string): StatementSync => {
    let s = cache.get(sql);
    if (!s) {
      s = db.prepare(sql);
      cache.set(sql, s);
    }
    return s;
  };
  const all = (sql: string, params?: Record<string, Param>): Row[] =>
    (params ? stmt(sql).all(params) : stmt(sql).all()) as Row[];
  const get = (sql: string, params?: Record<string, Param>): Row | undefined =>
    (params ? stmt(sql).get(params) : stmt(sql).get()) as Row | undefined;

  function tx<T>(fn: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const r = fn();
      db.exec("COMMIT");
      return r;
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw e;
    }
  }

  // ---- migrations ----
  const version = () => Number((db.prepare("PRAGMA user_version").get() as Row).user_version);
  for (let v = version(); v < MIGRATIONS.length; v++) {
    tx(() => {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    });
  }

  // ---- writes ----
  const ins = {
    host: () =>
      stmt(
        "INSERT INTO host_samples (ts,cpu,mem_used,mem_total,disk_used,disk_total,net_rx,net_tx,load1) VALUES (?,?,?,?,?,?,?,?,?)",
      ),
    container: () =>
      stmt(
        "INSERT INTO container_samples (ts,container,cpu,mem,mem_limit,running,restarts) VALUES (?,?,?,?,?,?,?)",
      ),
    check: () =>
      stmt(
        "INSERT INTO check_results (ts,service_id,check_id,ok,latency_ms,status_code,error) VALUES (?,?,?,?,?,?,?)",
      ),
    metrics: () =>
      stmt(
        "INSERT INTO service_metrics (ts,service_id,req_per_min,error_rate,p95_ms,heartbeat_age_s) VALUES (?,?,?,?,?,?)",
      ),
  };

  // ---- history ----
  function history(
    d: Desc,
    q: HistoryRange,
    keyFilter: Record<string, string>,
  ): HistoryPoint[] {
    const now = q.now ?? Date.now();
    const from = Math.floor(q.from);
    const to = Math.ceil(q.to);
    const points = Math.max(1, Math.floor(q.points ?? 120));
    const span = Math.max(1, to - from);
    const rawStart = hourFloor(now - RETENTION.rawMs);
    const useHourly = from < rawStart;
    let size = Math.max(1000, Math.ceil(span / points));
    if (useHourly) size = Math.max(HOUR_MS, Math.ceil(size / HOUR_MS) * HOUR_MS);

    const params: Record<string, Param> = { from, to, size };
    let rawWhere = "ts >= :from AND ts <= :to";
    let hourlyWhere = "bucket >= :fromH AND bucket <= :to";
    if (useHourly) params.fromH = hourFloor(from);
    for (const [k, v] of Object.entries(keyFilter)) {
      params[`k_${k}`] = v;
      rawWhere += ` AND ${k} = :k_${k}`;
      hourlyWhere += ` AND ${k} = :k_${k}`;
    }
    const rawSel = d.cols
      .map((c) => `${c.sql} AS ${c.sql}_avg, ${c.sql} AS ${c.sql}_min, ${c.sql} AS ${c.sql}_max, (${c.sql} IS NOT NULL) AS ${c.sql}_n`)
      .join(", ");
    const hourlySel = d.cols
      .map((c) => `${c.sql}_avg, ${c.sql}_min, ${c.sql}_max, ${c.sql}_n`)
      .join(", ");
    let src = `SELECT ts, ${rawSel} FROM ${d.raw} WHERE ${rawWhere}`;
    if (useHourly) {
      src += ` UNION ALL SELECT bucket AS ts, ${hourlySel} FROM ${d.hourly} WHERE ${hourlyWhere}`;
    }
    const outSel = d.cols
      .map((c) => {
        const base = `SUM(${c.sql}_avg * ${c.sql}_n) * 1.0 / NULLIF(SUM(${c.sql}_n), 0) AS ${c.sql}_a, MIN(${c.sql}_min) AS ${c.sql}_lo, MAX(${c.sql}_max) AS ${c.sql}_hi`;
        return base;
      })
      .join(", ");
    const sql = `SELECT (ts / CAST(:size AS INTEGER)) * CAST(:size AS INTEGER) AS t, ${outSel} FROM (${src}) GROUP BY t ORDER BY t`;
    return all(sql, params).map((r) => {
      const p: HistoryPoint = { ts: Number(r.t) };
      for (const c of d.cols) {
        if (c.agg === "max") {
          p[c.key] = num(r[`${c.sql}_hi`]);
        } else {
          p[c.key] = num(r[`${c.sql}_a`]);
          if (c.minmax) {
            p[`${c.key}Min`] = num(r[`${c.sql}_lo`]);
            p[`${c.key}Max`] = num(r[`${c.sql}_hi`]);
          }
        }
      }
      return p;
    });
  }

  // ---- maintenance ----
  function rollup(d: Desc, cutoff: number): number {
    const keyCols = d.keys.join(", ");
    const keyList = d.keys.length ? `${keyCols}, ` : "";
    const aggs = d.cols
      .map((c) => `AVG(${c.sql}), MIN(${c.sql}), MAX(${c.sql}), COUNT(${c.sql})`)
      .join(", ");
    const outCols = d.cols
      .map((c) => `${c.sql}_avg, ${c.sql}_min, ${c.sql}_max, ${c.sql}_n`)
      .join(", ");
    const sql = `INSERT OR REPLACE INTO ${d.hourly} (bucket, ${keyList}n, ${outCols})
      SELECT (ts / ${HOUR_MS}) * ${HOUR_MS}, ${keyList}COUNT(*), ${aggs}
      FROM ${d.raw} WHERE ts < ? GROUP BY 1${d.keys.length ? `, ${keyCols}` : ""}`;
    return Number(stmt(sql).run(cutoff).changes);
  }

  function runMaintenance(now: number = Date.now()): MaintenanceResult {
    const cutoff = hourFloor(now - RETENTION.rawMs);
    const hourlyCutoff = now - RETENTION.hourlyMs;
    const eventsCutoff = now - RETENTION.alertEventsMs;
    const res: MaintenanceResult = { rolledUpHours: 0, deletedRaw: 0, deletedHourly: 0, deletedAlertEvents: 0, deletedTelegramMessages: 0 };
    tx(() => {
      for (const d of DESCS) res.rolledUpHours += rollup(d, cutoff);
      res.rolledUpHours += Number(
        stmt(`INSERT OR REPLACE INTO check_hourly (bucket, service_id, check_id, n, ok_count, lat_avg, lat_max, lat_n)
          SELECT (ts / ${HOUR_MS}) * ${HOUR_MS}, service_id, check_id, COUNT(*), SUM(ok), AVG(latency_ms), MAX(latency_ms), COUNT(latency_ms)
          FROM check_results WHERE ts < ? GROUP BY 1, service_id, check_id`).run(cutoff).changes,
      );
      for (const t of ["host_samples", "container_samples", "check_results", "service_metrics"]) {
        res.deletedRaw += Number(stmt(`DELETE FROM ${t} WHERE ts < ?`).run(cutoff).changes);
      }
      for (const t of ["host_hourly", "container_hourly", "service_metrics_hourly", "check_hourly"]) {
        res.deletedHourly += Number(stmt(`DELETE FROM ${t} WHERE bucket < ?`).run(hourlyCutoff).changes);
      }
      res.deletedAlertEvents = Number(
        stmt("DELETE FROM alert_events WHERE started_at < ?").run(eventsCutoff).changes,
      );
      res.deletedTelegramMessages = Number(
        stmt("DELETE FROM telegram_messages WHERE sent_at < ?").run(eventsCutoff).changes,
      );
      stmt("DELETE FROM telegram_message_texts WHERE sent_at < ?").run(eventsCutoff);
    });
    try {
      db.exec("PRAGMA optimize");
    } catch {
      /* best effort */
    }
    return res;
  }

  // ---- checks ----
  function checkFilter(q: { serviceId: string; checkId?: string }) {
    const params: Record<string, Param> = { sid: q.serviceId };
    let extra = "";
    if (q.checkId !== undefined) {
      params.cid = q.checkId;
      extra = " AND check_id = :cid";
    }
    return { params, extra };
  }

  function mapAlertEvent(r: Row): AlertEvent {
    return {
      id: String(r.id),
      ruleId: String(r.rule_id),
      target: String(r.target),
      severity: String(r.severity),
      state: String(r.state),
      value: num(r.value),
      threshold: num(r.threshold),
      message: String(r.message ?? ""),
      source: String(r.source ?? ""),
      startedAt: Number(r.started_at),
      resolvedAt: num(r.resolved_at),
      ackedAt: num(r.acked_at),
      ackedBy: r.acked_by === null || r.acked_by === undefined ? null : String(r.acked_by),
      ackSource: r.ack_source === null || r.ack_source === undefined ? null : String(r.ack_source),
      test: Number(r.test) === 1,
    };
  }

  const store: Store = {
    path: filePath,
    close() {
      cache.clear();
      db.close();
    },
    schemaVersion: version,

    insertHostSample(s) {
      ins.host().run(s.ts, nz(s.cpu), nz(s.memUsed), nz(s.memTotal), nz(s.diskUsed), nz(s.diskTotal), nz(s.netRx), nz(s.netTx), nz(s.load1));
    },
    insertContainerSamples(rows) {
      if (rows.length === 0) return;
      tx(() => {
        const st = ins.container();
        for (const r of rows) st.run(r.ts, r.container, nz(r.cpu), nz(r.mem), nz(r.memLimit), r.running ? 1 : 0, nz(r.restarts));
      });
    },
    insertCheckResult(r) {
      ins.check().run(r.ts, r.serviceId, r.checkId, r.ok ? 1 : 0, nz(r.latencyMs), nz(r.statusCode), r.error ?? null);
    },
    insertServiceMetrics(rows) {
      if (rows.length === 0) return;
      tx(() => {
        const st = ins.metrics();
        for (const r of rows) st.run(r.ts, r.serviceId, nz(r.reqPerMin), nz(r.errorRate), nz(r.p95Ms), nz(r.heartbeatAgeS));
      });
    },

    runMaintenance,

    queryHostHistory: (q) => history(HOST, q, {}),
    queryContainerHistory: (q) => history(CONTAINER, q, { container: q.container }),
    queryServiceMetricsHistory: (q) => history(SERVICE_METRICS, q, { service_id: q.serviceId }),

    queryCheckHistory(q) {
      const now = q.now ?? Date.now();
      const from = Math.floor(q.from);
      const to = Math.ceil(q.to);
      const points = Math.max(1, Math.floor(q.points ?? 120));
      const useHourly = from < hourFloor(now - RETENTION.rawMs);
      let size = Math.max(1000, Math.ceil(Math.max(1, to - from) / points));
      if (useHourly) size = Math.max(HOUR_MS, Math.ceil(size / HOUR_MS) * HOUR_MS);
      const { params, extra } = checkFilter(q);
      Object.assign(params, { from, to, size });
      if (useHourly) params.fromH = hourFloor(from);
      let src = `SELECT ts, 1 AS n, ok AS ok_count, latency_ms AS lat_avg, latency_ms AS lat_max, (latency_ms IS NOT NULL) AS lat_n
        FROM check_results WHERE service_id = :sid${extra} AND ts >= :from AND ts <= :to`;
      if (useHourly) {
        src += ` UNION ALL SELECT bucket, n, ok_count, lat_avg, lat_max, lat_n FROM check_hourly
          WHERE service_id = :sid${extra} AND bucket >= :fromH AND bucket <= :to`;
      }
      const sql = `SELECT (ts / CAST(:size AS INTEGER)) * CAST(:size AS INTEGER) AS t, SUM(n) AS n, SUM(ok_count) AS ok_count,
        SUM(lat_avg * lat_n) * 1.0 / NULLIF(SUM(lat_n), 0) AS lat_avg, MAX(lat_max) AS lat_max
        FROM (${src}) GROUP BY t ORDER BY t`;
      return all(sql, params).map(
        (r): CheckHistoryPoint => ({
          ts: Number(r.t),
          count: n0(r.n),
          okCount: n0(r.ok_count),
          avgLatencyMs: num(r.lat_avg),
          maxLatencyMs: num(r.lat_max),
        }),
      );
    },

    queryUptime(q): Uptime {
      const { params, extra } = checkFilter(q);
      Object.assign(params, { from: Math.floor(q.from), to: Math.ceil(q.to), fromH: hourFloor(q.from) });
      const r = get(
        `SELECT COALESCE(SUM(n), 0) AS total, COALESCE(SUM(ok), 0) AS ok FROM (
          SELECT COUNT(*) AS n, COALESCE(SUM(ok), 0) AS ok FROM check_results
            WHERE service_id = :sid${extra} AND ts >= :from AND ts <= :to
          UNION ALL
          SELECT COALESCE(SUM(n), 0), COALESCE(SUM(ok_count), 0) FROM check_hourly
            WHERE service_id = :sid${extra} AND bucket >= :fromH AND bucket <= :to)`,
        params,
      );
      const total = n0(r?.total);
      const ok = n0(r?.ok);
      return { total, ok, percent: percent(ok, total) };
    },

    queryUptimeBars(q): UptimeDay[] {
      const days = q.days ?? 90;
      const now = q.now ?? Date.now();
      const first = Math.floor(now / DAY_MS) * DAY_MS - (days - 1) * DAY_MS;
      const rows = all(
        `SELECT d, SUM(n) AS total, SUM(ok) AS ok FROM (
          SELECT strftime('%Y-%m-%d', ts / 1000, 'unixepoch') AS d, COUNT(*) AS n, SUM(ok) AS ok
            FROM check_results WHERE service_id = :sid AND ts >= :first AND ts <= :now GROUP BY d
          UNION ALL
          SELECT strftime('%Y-%m-%d', bucket / 1000, 'unixepoch') AS d, SUM(n), SUM(ok_count)
            FROM check_hourly WHERE service_id = :sid AND bucket >= :first AND bucket <= :now GROUP BY d)
         GROUP BY d`,
        { sid: q.serviceId, first, now },
      );
      const byDay = new Map(rows.map((r) => [String(r.d), r]));
      const out: UptimeDay[] = [];
      for (let i = 0; i < days; i++) {
        const day = new Date(first + i * DAY_MS).toISOString().slice(0, 10);
        const r = byDay.get(day);
        const total = n0(r?.total);
        const ok = n0(r?.ok);
        out.push({ day, total, ok, percent: percent(ok, total) });
      }
      return out;
    },

    queryRecentCheckOutcomes({ serviceId, checkId, since, limit }) {
      return all(`SELECT ts, ok FROM check_results WHERE service_id = :sid AND check_id = :cid AND ts >= :since ORDER BY ts DESC LIMIT :limit`, {
        sid: serviceId,
        cid: checkId,
        since,
        limit: Math.max(1, Math.floor(limit)),
      }).map((r) => ({ ts: Number(r.ts), ok: Number(r.ok) === 1 }));
    },

    queryLatestCheckResults(serviceId) {
      const rows = all(
        `SELECT c.* FROM check_results c WHERE c.service_id = :sid AND c.ts = (
           SELECT MAX(ts) FROM check_results WHERE service_id = c.service_id AND check_id = c.check_id)
         ORDER BY c.check_id`,
        { sid: serviceId },
      );
      const seen = new Set<string>();
      const out: CheckResultRow[] = [];
      for (const r of rows) {
        const checkId = String(r.check_id);
        if (seen.has(checkId)) continue;
        seen.add(checkId);
        out.push({
          ts: Number(r.ts),
          serviceId: String(r.service_id),
          checkId,
          ok: Number(r.ok) === 1,
          latencyMs: num(r.latency_ms),
          statusCode: num(r.status_code),
          error: r.error === null || r.error === undefined ? null : String(r.error),
        });
      }
      return out;
    },

    upsertAlertState(s) {
      // acked_at semantics: an explicit ackedAt (including null) is stored as given. When omitted, the stored
      // ack is kept while the same firing incident continues (same `since`, still firing) and cleared when the
      // incident changes, so a plain engine upsert never wipes an ack by accident but a new incident starts un-acked.
      stmt(
        `INSERT INTO alert_state (rule_id, target, state, since, value, last_notified_at, acked_at) VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(rule_id, target) DO UPDATE SET state = excluded.state, since = excluded.since,
           value = excluded.value, last_notified_at = excluded.last_notified_at,
           acked_at = CASE
             WHEN ? THEN excluded.acked_at
             WHEN excluded.state = 'firing' AND alert_state.state = 'firing' AND excluded.since = alert_state.since THEN alert_state.acked_at
             ELSE NULL END`,
      ).run(
        s.ruleId, s.target, s.state, s.since, nz(s.value), s.lastNotifiedAt ?? null, s.ackedAt ?? null,
        s.ackedAt !== undefined ? 1 : 0,
      );
    },
    getAlertStates() {
      return all("SELECT * FROM alert_state ORDER BY rule_id, target").map(
        (r): AlertStateRow => ({
          ruleId: String(r.rule_id),
          target: String(r.target),
          state: String(r.state),
          since: Number(r.since),
          value: num(r.value),
          lastNotifiedAt: num(r.last_notified_at),
          ackedAt: num(r.acked_at),
        }),
      );
    },
    deleteAlertState(ruleId, target) {
      stmt("DELETE FROM alert_state WHERE rule_id = ? AND target = ?").run(ruleId, target);
    },
    insertAlertEvent(e) {
      stmt(
        `INSERT OR REPLACE INTO alert_events (id, rule_id, target, severity, state, value, threshold, message, source, started_at, resolved_at, acked_at, acked_by, ack_source, test)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        e.id, e.ruleId, e.target, e.severity, e.state, nz(e.value), nz(e.threshold), e.message, e.source, e.startedAt,
        e.resolvedAt ?? null, e.ackedAt ?? null, e.ackedBy ?? null, e.ackSource ?? null, e.test ? 1 : 0,
      );
    },
    resolveAlertEvent(id, resolvedAt) {
      stmt("UPDATE alert_events SET state = 'resolved', resolved_at = ? WHERE id = ?").run(resolvedAt, id);
    },
    listAlertEvents(q = {}) {
      const params: Record<string, Param> = { limit: Math.max(1, Math.min(q.limit ?? 50, 1000)) };
      const where: string[] = [];
      if (q.state) {
        params.state = q.state;
        where.push("state = :state");
      }
      if (q.source) {
        params.source = q.source;
        where.push("source = :source");
      }
      if (q.test !== undefined) {
        params.test = q.test ? 1 : 0;
        where.push("test = :test");
      }
      if (q.serviceId) {
        // target is the service id itself or "<serviceId>:<detail>" / "<serviceId>/<detail>"
        const esc = q.serviceId.replace(/[\\%_]/g, (m) => `\\${m}`);
        params.sid = q.serviceId;
        params.p1 = `${esc}:%`;
        params.p2 = `${esc}/%`;
        where.push("(target = :sid OR target LIKE :p1 ESCAPE '\\' OR target LIKE :p2 ESCAPE '\\')");
      }
      const sql = `SELECT * FROM alert_events ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY started_at DESC, id LIMIT :limit`;
      return all(sql, params).map(mapAlertEvent);
    },

    getAlertEvent(id) {
      const r = get("SELECT * FROM alert_events WHERE id = :id", { id });
      return r ? mapAlertEvent(r) : null;
    },
    ackAlertEvent(id, ack) {
      return tx(() => {
        const res = stmt(
          "UPDATE alert_events SET acked_at = ?, acked_by = ?, ack_source = ? WHERE id = ? AND acked_at IS NULL",
        ).run(ack.at, ack.by, ack.source, id);
        const row = get("SELECT * FROM alert_events WHERE id = :id", { id });
        if (!row) return null;
        const event = mapAlertEvent(row);
        const changed = Number(res.changes) > 0;
        // Only the same firing incident: state firing and since = the event's start. Test events share a real
        // rule and target but are never a tracked incident, so they never touch alert_state.
        if (changed && !event.test) {
          stmt(
            "UPDATE alert_state SET acked_at = ? WHERE rule_id = ? AND target = ? AND state = 'firing' AND since = ? AND acked_at IS NULL",
          ).run(ack.at, event.ruleId, event.target, event.startedAt);
        }
        return { event, changed };
      });
    },
    linkTelegramMessage(l) {
      const st = stmt("INSERT OR IGNORE INTO telegram_messages (chat_id, message_id, event_id, sent_at) VALUES (?,?,?,?)");
      tx(() => {
        for (const eventId of l.eventIds) st.run(l.chatId, l.messageId, eventId, l.sentAt);
      });
    },
    telegramMessagesForEvent(eventId) {
      return all("SELECT chat_id, message_id FROM telegram_messages WHERE event_id = :eventId ORDER BY sent_at, message_id", { eventId }).map(
        (r) => ({ chatId: String(r.chat_id), messageId: Number(r.message_id) }),
      );
    },
    saveTelegramMessageText(m) {
      // sent_at stays the first send's time: retention counts from when the message was sent, not last edited.
      stmt(
        `INSERT INTO telegram_message_texts (chat_id, message_id, html, keyboard, lines, sent_at) VALUES (?,?,?,?,?,?)
         ON CONFLICT (chat_id, message_id) DO UPDATE SET html = excluded.html, keyboard = excluded.keyboard, lines = excluded.lines`,
      ).run(m.chatId, m.messageId, m.html, JSON.stringify(m.keyboard), JSON.stringify(m.lines), m.sentAt);
    },
    telegramMessageText(chatId, messageId) {
      const row = get("SELECT html, keyboard, lines FROM telegram_message_texts WHERE chat_id = :chatId AND message_id = :messageId", { chatId, messageId });
      if (!row) return null;
      try {
        const keyboard = JSON.parse(String(row.keyboard));
        const lines = JSON.parse(String(row.lines));
        if (!Array.isArray(keyboard) || !lines || typeof lines !== "object" || Array.isArray(lines)) return null;
        return { html: String(row.html), keyboard, lines };
      } catch {
        return null;
      }
    },
    eventsForTelegramMessage(chatId, messageId) {
      return all("SELECT event_id FROM telegram_messages WHERE chat_id = :chatId AND message_id = :messageId ORDER BY event_id", { chatId, messageId }).map((r) =>
        String(r.event_id),
      );
    },

    dbStats(): DbStats {
      let sizeBytes = 0;
      if (!inMemory) {
        for (const suffix of ["", "-wal", "-shm"]) {
          try {
            sizeBytes += fs.statSync(filePath + suffix).size;
          } catch {
            /* missing */
          }
        }
      }
      const rows: Record<string, number> = {};
      for (const t of ALL_TABLES) rows[t] = n0(get(`SELECT COUNT(*) AS c FROM ${t}`)?.c);
      return { path: filePath, sizeBytes, rows };
    },
  };
  return store;
}

const G = globalThis as typeof globalThis & { __obsyStore?: Store };

/** One store per process (survives Next.js module reloads). */
export function getStore(filePath?: string): Store {
  if (!G.__obsyStore) G.__obsyStore = openStore(filePath ?? defaultDbPath());
  return G.__obsyStore;
}

export function closeStore(): void {
  G.__obsyStore?.close();
  G.__obsyStore = undefined;
}
