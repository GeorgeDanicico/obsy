# Storage

Obsy stores its history and its alert state in one SQLite file: `<config dir>/obsy.db`.

Source files: `lib/store/schema.ts`, `lib/store/store.ts`, `lib/store/types.ts`.

## 1. Engine and settings

| Item | Value |
| --- | --- |
| Driver | `node:sqlite` (`DatabaseSync`), built into Node.js ≥ 22.5 |
| Loading | `process.getBuiltinModule("node:sqlite")`, so that bundlers never try to resolve the experimental module |
| Journal | `WAL` (not for `:memory:`) |
| `synchronous` | `NORMAL` |
| `busy_timeout` | 3000 ms |
| `foreign_keys` | `ON` |
| Statements | Prepared one time and cached by SQL text |
| Transactions | `BEGIN IMMEDIATE` … `COMMIT` / `ROLLBACK` |
| Instance | One per process (`getStore()`, on `globalThis.__obsyStore`) |

If the file cannot be opened (corrupt file, failed migration), `openStore()` closes the handle and throws.
The collector and the alert engine catch this, continue in memory, and retry every 5 minutes.

## 2. Schema

The schema is versioned with SQLite `PRAGMA user_version`.
`MIGRATIONS` in `schema.ts` is an append-only list: entry `i` migrates from version `i` to `i + 1`.
There are three migrations: version 0 → 1 creates the tables, version 1 → 2 adds the acknowledgement, test alert and Telegram link columns and table, and version 2 → 3 adds `telegram_message_texts` (section 2.3). A database that is started by this code ends at `user_version = 3`. Migrations run in one start-up step, so back up `obsy.db` before you upgrade if the history matters to you.

```mermaid
erDiagram
    host_samples {
        INTEGER ts "ms, start of minute"
        REAL cpu "%"
        REAL mem_used "bytes"
        REAL mem_total
        REAL disk_used
        REAL disk_total
        REAL net_rx "bytes/s"
        REAL net_tx "bytes/s"
        REAL load1
    }
    container_samples {
        INTEGER ts
        TEXT container "Docker name"
        REAL cpu "%"
        REAL mem "bytes"
        REAL mem_limit
        INTEGER running "0/1"
        INTEGER restarts "Docker RestartCount"
    }
    check_results {
        INTEGER ts "ms, end of run"
        TEXT service_id
        TEXT check_id
        INTEGER ok "0/1"
        REAL latency_ms
        INTEGER status_code
        TEXT error
    }
    service_metrics {
        INTEGER ts
        TEXT service_id
        REAL req_per_min
        REAL error_rate "0..1"
        REAL p95_ms
        REAL heartbeat_age_s
    }
    alert_events {
        TEXT id PK "sha1(rule, target, since)[0..20] or ai-…"
        TEXT rule_id
        TEXT target
        TEXT severity
        TEXT state "firing | resolved"
        REAL value
        REAL threshold
        TEXT message
        TEXT source "engine or ai (default empty)"
        INTEGER started_at
        INTEGER resolved_at
        INTEGER acked_at "v2, null = not acknowledged"
        TEXT acked_by "v2, Telegram name or Tailscale login"
        TEXT ack_source "v2, telegram | web"
        INTEGER test "v2, 0/1: test alert"
    }
    alert_state {
        TEXT rule_id PK
        TEXT target PK
        TEXT state "pending | firing"
        INTEGER since
        REAL value
        INTEGER last_notified_at
        INTEGER acked_at "v2, ack of the firing incident"
    }
    telegram_messages {
        TEXT chat_id PK
        INTEGER message_id PK
        TEXT event_id PK "v2"
        INTEGER sent_at
    }
    telegram_message_texts {
        TEXT chat_id PK "v3"
        INTEGER message_id PK
        TEXT html
        TEXT keyboard "JSON"
        TEXT lines "JSON, event id to its line"
        INTEGER sent_at
    }
    host_hourly {
        INTEGER bucket PK "start of hour"
        INTEGER n
        REAL col_avg_min_max_n "per column"
    }
    container_hourly {
        INTEGER bucket PK
        TEXT container PK
        INTEGER n
        REAL col_avg_min_max_n
    }
    service_metrics_hourly {
        INTEGER bucket PK
        TEXT service_id PK
        INTEGER n
        REAL col_avg_min_max_n
    }
    check_hourly {
        INTEGER bucket PK
        TEXT service_id PK
        TEXT check_id PK
        INTEGER n
        INTEGER ok_count
        REAL lat_avg
        REAL lat_max
        INTEGER lat_n
    }
    host_samples ||..|| host_hourly : "rolled up into"
    container_samples ||..|| container_hourly : "rolled up into"
    service_metrics ||..|| service_metrics_hourly : "rolled up into"
    check_results ||..|| check_hourly : "rolled up into"
    alert_state ||..o| alert_events : "a firing state has one open event"
    alert_events ||..o{ telegram_messages : "linked by event_id (a message can hold several events)"
    telegram_messages }o..|| telegram_message_texts : "same chat_id and message_id"
```

There are no foreign keys between tables. Service ids and container names come from `services.json`, which can change at any time.

### 2.1 Indexes

| Table | Indexes |
| --- | --- |
| `host_samples` | `ts` |
| `container_samples` | `ts`; `(container, ts)` |
| `check_results` | `ts`; `(service_id, check_id, ts)` |
| `service_metrics` | `ts`; `(service_id, ts)` |
| `alert_events` | `started_at`; `target` |
| `telegram_messages` | Primary key `(chat_id, message_id, event_id)` `WITHOUT ROWID`; `event_id` (v2) |
| `telegram_message_texts` | Primary key `(chat_id, message_id)` `WITHOUT ROWID` (v3) |
| `*_hourly` | Primary key `(bucket, keys…)` `WITHOUT ROWID`; plus `(key, bucket)` for container, service and check |

### 2.2 Hourly tables

The hourly tables are generated from a description (`Desc`) of each raw table.
For each column `c` they have four columns: `c_avg`, `c_min`, `c_max`, `c_n` (the number of non-null values).
`n` is the number of raw rows in the hour.
The column `restarts` of containers uses `max` only.

### 2.3 Version 2: acknowledgements, test alerts, Telegram links

Migration 1 → 2 (`MIGRATIONS[1]` in `schema.ts`) changes the alert tables only:

| Table | Column | Meaning |
| --- | --- | --- |
| `alert_events` | `acked_at` | When the event was acknowledged. `NULL` = not acknowledged. |
| `alert_events` | `acked_by` | Who acknowledged it: for Telegram, `@username`, else the first name, else the numeric user id, else `someone`; for the web, the Tailscale login of the user (`web` when there is none). |
| `alert_events` | `ack_source` | `telegram` or `web`. |
| `alert_events` | `test` | `1` for a test alert (`id` starts with `test-`), else `0`. Test rows never affect real alert state. |
| `alert_state` | `acked_at` | The acknowledgement of the current firing incident. It is kept on a plain upsert, so a restart does not forget it. |
| `telegram_messages` | `(chat_id, message_id, event_id)` | Which Telegram message shows which event. One message can show several events (batches, "Ack all"). Used to edit the message after an ack and to reply under it when the alert resolves. |
| `telegram_message_texts` | `(chat_id, message_id)` | The message as last sent or edited: `html`, `keyboard` (JSON) and `lines` (JSON: each alert's line by event id, whose dot turns 🟠 on ack). Lets an ack rewrite the message after a restart. An edit replaces the row but keeps `sent_at`. |

The first ack wins: `ackAlertEvent` writes only while `acked_at IS NULL`, so a second ack keeps the first `acked_by` and `acked_at`.
Rows in `telegram_messages` and `telegram_message_texts` are removed with the alert events (365 days by `sent_at`, section 3).

Test rows in `alert_events` come from `POST /api/alerts/test`. The AI rate limit ignores them (`test: false` in the query).

## 3. Retention and roll-up

`RETENTION` in `schema.ts`:

| Data | Kept |
| --- | --- |
| Raw rows (1-minute samples, check results, service metrics) | 7 days |
| Hourly rows | 90 days |
| Alert events, with their Telegram message links and texts (`telegram_messages`, `telegram_message_texts`) | 365 days |

`runMaintenance(now)` runs one time at start and then every hour. It does the roll-ups and the deletes in one transaction. After the commit, it runs `PRAGMA optimize`:

```mermaid
flowchart TB
    S["cutoff = start of hour (now − 7 days)"] --> R1["INSERT OR REPLACE INTO *_hourly<br/>SELECT hour, keys, COUNT, AVG, MIN, MAX, COUNT(col)<br/>FROM raw WHERE ts less than cutoff GROUP BY hour, keys"]
    R1 --> R2["INSERT OR REPLACE INTO check_hourly<br/>COUNT, SUM(ok), AVG(latency), MAX(latency)"]
    R2 --> D1["DELETE raw rows WHERE ts less than cutoff"]
    D1 --> D2["DELETE hourly rows WHERE bucket less than now − 90 days"]
    D2 --> D3["DELETE alert_events WHERE started_at less than now − 365 days;<br/>DELETE telegram_messages and telegram_message_texts WHERE sent_at less than the same cutoff"]
    D3 --> CM["COMMIT"]
    CM --> O["PRAGMA optimize (best effort, outside the transaction)"]
```

The cutoff is aligned to the hour. So an hour is never split between raw and hourly data.
`INSERT OR REPLACE` makes the roll-up idempotent: a repeated run gives the same rows.

The v2 plan estimates the database at less than 20 MB. The code does not enforce a size limit.

## 4. History queries

`queryHostHistory`, `queryContainerHistory`, `queryServiceMetricsHistory` and `queryCheckHistory` return a fixed number of points (default 120) for any range.

```mermaid
flowchart LR
    Q["from, to, points"] --> A{"from less than start of raw data?<br/>(now − 7 d, hour aligned)"}
    A -->|no| RAW["SELECT from raw table"]
    A -->|yes| U["raw rows UNION ALL hourly rows"]
    RAW --> G["GROUP BY floor(ts / size) * size"]
    U --> G
    G --> P["points: avg (weighted by n), min, max"]
```

| Rule | Detail |
| --- | --- |
| Bucket size | `max(1000 ms, span / points)`. When hourly rows are used, it is rounded up to whole hours. |
| Average | `SUM(avg × n) / SUM(n)`. A raw row counts as one sample. An hourly row counts as `n` samples. So averages stay correct when raw and hourly rows mix. |
| Min, max | `MIN(min)`, `MAX(max)` |
| Output keys | camelCase, for example `cpu`, `cpuMin`, `cpuMax`, `memUsed`, `netRx` |
| Check history | `count`, `okCount`, `avgLatencyMs`, `maxLatencyMs` per bucket |

## 5. Uptime queries

| Query | Result |
| --- | --- |
| `queryUptime({ serviceId, checkId?, from, to })` | `{ total, ok, percent }` from raw and hourly check rows |
| `queryUptimeBars({ serviceId, days = 90 })` | One entry per UTC day: `{ day, total, ok, percent }` |
| `queryLatestCheckResults(serviceId)` | The newest row of each check |
| `queryRecentCheckOutcomes({ serviceId, checkId, since, limit })` | Newest-first `{ ts, ok }`, used to restore a failure streak |

`lib/status/build.ts` combines them:

- **Uptime 24 h / 7 d / 30 d.** With checks: `ok / total` over the configured checks only. Without check data: the lowest "running" percentage of the service's containers.
- **90 uptime bars.** Check results first. For days without check data, container samples.

## 6. Alert tables

| Function | Use |
| --- | --- |
| `upsertAlertState(row)` | Save a PENDING or FIRING state (with `ackedAt` when given) |
| `getAlertStates()` | Load all states at engine start |
| `deleteAlertState(rule, target)` | State back to OK |
| `insertAlertEvent(event)` | New event when an alert fires (or an AI or test event) |
| `resolveAlertEvent(id, at)` | Set `state = resolved`, `resolved_at` |
| `getAlertEvent(id)` | One event, or `null` |
| `ackAlertEvent(id, { at, by, source })` | First ack only (`acked_at IS NULL`). Returns the event and `changed`; also sets `alert_state.acked_at` for the same firing incident (never for test events) |
| `linkTelegramMessage({ chatId, messageId, eventIds, sentAt })` | Records which events a Telegram message shows (`INSERT OR IGNORE`) |
| `telegramMessagesForEvent(eventId)` | The Telegram messages that show an event (to edit them after an ack) |
| `eventsForTelegramMessage(chatId, messageId)` | The events a message shows (the "Ack" button of a tap) |
| `listAlertEvents({ limit, serviceId, state, source, test })` | Incidents for the UI and the API. `test: false` hides test rows, `test: true` shows only them. |

`alert_state` makes the engine survive a restart: no duplicate "firing" message and no lost alert.
An acknowledged firing alert keeps its ack across a restart, so it still gets no reminders.

## 7. Diagnostics

`dbStats()` returns the file path, its size (`obsy.db` + `-wal` + `-shm`), and the number of rows per table.
The Settings page shows it.
