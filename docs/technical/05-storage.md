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
Today there is one migration (version 0 → 1).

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
    }
    alert_state {
        TEXT rule_id PK
        TEXT target PK
        TEXT state "pending | firing"
        INTEGER since
        REAL value
        INTEGER last_notified_at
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
| `*_hourly` | Primary key `(bucket, keys…)` `WITHOUT ROWID`; plus `(key, bucket)` for container, service and check |

### 2.2 Hourly tables

The hourly tables are generated from a description (`Desc`) of each raw table.
For each column `c` they have four columns: `c_avg`, `c_min`, `c_max`, `c_n` (the number of non-null values).
`n` is the number of raw rows in the hour.
The column `restarts` of containers uses `max` only.

## 3. Retention and roll-up

`RETENTION` in `schema.ts`:

| Data | Kept |
| --- | --- |
| Raw rows (1-minute samples, check results, service metrics) | 7 days |
| Hourly rows | 90 days |
| Alert events | 365 days |

`runMaintenance(now)` runs one time at start and then every hour. It does the roll-ups and the deletes in one transaction. After the commit, it runs `PRAGMA optimize`:

```mermaid
flowchart TB
    S["cutoff = start of hour (now − 7 days)"] --> R1["INSERT OR REPLACE INTO *_hourly<br/>SELECT hour, keys, COUNT, AVG, MIN, MAX, COUNT(col)<br/>FROM raw WHERE ts less than cutoff GROUP BY hour, keys"]
    R1 --> R2["INSERT OR REPLACE INTO check_hourly<br/>COUNT, SUM(ok), AVG(latency), MAX(latency)"]
    R2 --> D1["DELETE raw rows WHERE ts less than cutoff"]
    D1 --> D2["DELETE hourly rows WHERE bucket less than now − 90 days"]
    D2 --> D3["DELETE alert_events WHERE started_at less than now − 365 days"]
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
| `upsertAlertState(row)` | Save a PENDING or FIRING state |
| `getAlertStates()` | Load all states at engine start |
| `deleteAlertState(rule, target)` | State back to OK |
| `insertAlertEvent(event)` | New event when an alert fires (or an AI event) |
| `resolveAlertEvent(id, at)` | Set `state = resolved`, `resolved_at` |
| `listAlertEvents({ limit, serviceId, state, source })` | Incidents for the UI and the API |

`alert_state` makes the engine survive a restart: no duplicate "firing" message and no lost alert.

## 7. Diagnostics

`dbStats()` returns the file path, its size (`obsy.db` + `-wal` + `-shm`), and the number of rows per table.
The Settings page shows it.
