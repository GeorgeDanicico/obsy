# Logs

Obsy does not store logs. It reads them from Docker when a person or a job asks.
This document describes the log service: reads, searches, live tails and log metrics.

Source files: `lib/logs/*` (server), `lib/logs/view/*` (pure helpers for the Logs page), `app/(dashboard)/logs/*` (page), `app/api/logs/*` (routes).

## 1. Structure

```mermaid
flowchart TB
    subgraph Routes
        R1["GET /api/logs"]
        R2["GET /api/logs/stream (SSE)"]
        R3["GET /api/logs/metrics"]
    end
    subgraph LogService["createLogService() — service.ts"]
        RL["read limiter<br/>2 active, 8 waiting, 15 s wait"]
        TL["tail limiter<br/>3 active"]
        SC["scanSource()"]
        MC["metrics cache<br/>30 s, shared"]
    end
    P["params.ts<br/>validate query"]
    D["docker.ts<br/>spawn docker logs (no shell)"]
    L["lines.ts<br/>split, parse, filter"]
    M["metrics.ts<br/>request + tick stats"]
    R1 --> P --> RL --> SC --> D
    R2 --> P --> TL --> D
    R3 --> MC --> RL
    SC --> L
    MC --> M
    COL["Collector logMetrics job"] --> MC
```

## 2. Sources and ids

The log service reads only containers listed in `services.json`.
Each source has the **app id** of the container (see [app ids](03-configuration.md#34-app-ids)).
The API accepts app ids only. It never accepts a container name from the client.

## 3. Reads (`GET /api/logs`)

### 3.1 Parameters

| Parameter | Rule | Default |
| --- | --- | --- |
| `container` | An app id from `services.json` | — (required, except with `requestId`) |
| `since` | `15m`, `1h`, `3d` (number + `m`/`h`/`d`), `today`, or ISO time with a zone. At most 7 days back. | `1h` (`3d` for a request-id search) |
| `until` | ISO time with a zone | now |
| `level` | Lowest level: `debug`, `info`, `warn`, `error` | all |
| `q` | Text, at most 100 characters, case-insensitive | — |
| `requestId` | `[A-Za-z0-9_-]{1,64}` | — |
| `event` | `[A-Za-z0-9_.:-]{1,64}` | — |
| `limit` | 1–2000 | 500 |

`requestId` without `container` searches **every** configured container over 3 days.

### 3.2 How one read works

```mermaid
sequenceDiagram
    autonumber
    participant R as Route
    participant L as Read limiter
    participant D as docker logs
    participant S as LineSplitter + parser
    participant N as NewestEntries(limit)
    R->>L: acquire() (wait ≤ 15 s, else 429 Retry-After: 2)
    L-->>R: a release() function
    R->>D: docker logs --timestamps --since ‹t› [--until ‹t›] ‹container›
    loop each chunk of stdout / stderr
        D-->>S: text
        S->>S: split lines (max 16 KiB, longer lines clipped)
        S->>S: parse Docker timestamp, parse JSON content
        S->>S: mightMatch(raw) then matchesFilter(line)
        S->>N: keep the newest `limit` entries
    end
    Note over R,D: stop after 10 s (truncated = true)
    R->>L: release()
    R-->>R: newest first, { lines, truncated, scanned }
```

| Limit | Value |
| --- | --- |
| Concurrent reads | 2 |
| Reads that may wait | 8, each for at most 15 s; beyond that: `429` with `Retry-After: 2` |
| Read duration | 10 s, then the process is stopped and the answer is `truncated` |
| Line length | 16 KiB; longer lines are cut and get `clipped: true` |
| Process stop | `SIGTERM`, then `SIGKILL` after 2 s |

A request-id search across containers merges the results of each container (`mergeNewest`) and reports the containers that failed in `errors`.

### 3.3 Line parsing (`lines.ts`)

```mermaid
flowchart LR
    RAW["2026-12-02T10:00:00.123456789Z {json}"] --> TS{"Docker timestamp<br/>prefix?"}
    TS -->|no| CLI["CLI message<br/>(e.g. 'No such container')"]
    TS -->|yes| J{"content is a<br/>JSON object?"}
    J -->|yes| JL["level (string or pino number),<br/>event (else 'json', max 200 chars),<br/>requestId, fields"]
    J -->|no| RL["level: info, event: raw, message"]
```

Each `LogLine` has: `ts` (RFC 3339 with nanoseconds), `container` (the app id), `stream` (`stdout`/`stderr`), `level`, `event`, optional `requestId`, `message` (raw lines) or `fields` (JSON lines), optional `clipped`.

Level mapping accepts names (`trace`/`debug` → debug; `warn`/`warning` → warn; `error`/`fatal`/`critical`/`panic` → error; anything else → info) and pino numbers (< 30 debug, 30–39 info, 40–49 warn, ≥ 50 error).
`since=today` means local midnight of the Obsy process.

Filter rules:

- `mightMatch()` does cheap text checks on the raw line first, so most lines never reach `JSON.parse`.
- `level` keeps lines at or above the level.
- `requestId` matches the line's `requestId`, or `fields.relatedRequestId` (a browser report about a failed request).
- `q` is a lowercase substring of the raw content.
- `event` matches the line's `event` exactly. Raw lines have the event `raw`. JSON lines with no `event` field have the event `json`.

## 4. Live tail (`GET /api/logs/stream`)

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser (fetch + stream reader)
    participant R as Route
    participant T as Tail limiter (3)
    participant D as docker logs --follow
    B->>R: GET /api/logs/stream?container=web&level=warn
    R->>T: acquire() (none free: 429 Retry-After: 10)
    R->>D: docker logs --follow --timestamps --since 1s ‹container›
    R-->>B: ": connected"
    loop every line that matches the filter
        D-->>R: line
        R-->>B: "data: {LogLine}"
    end
    loop every 15 s
        R-->>B: ": ping"
    end
    alt 15 min elapsed
        R-->>B: "event: end  data: {reason: timeout}"
    else docker process could not start
        R-->>B: "event: end  data: {reason: failed}"
    else docker process ended
        R-->>B: "event: end  data: {reason: not_found or exited}"
    else client closed
        R->>D: stop
    end
    R->>T: release()
```

If the client closed the request before the tail starts, the route answers `499` and does not start `docker logs`.

The page (`use-live-tail.ts`) keeps at most 1000 lines, newest on top.
It closes the stream when the tab is hidden for 1 minute (to free one of the 3 slots) and opens it again when the tab is visible.

## 5. Log metrics

### 5.1 What the application must log

Obsy computes metrics only from JSON lines with these events:

```json
{"level":"info","event":"request","route":"/api/expenses/:id","status":200,"ms":42,"requestId":"9f1c2a"}
{"level":"info","event":"tick"}
```

| Event | Fields used |
| --- | --- |
| `request` | `status` (number, required), `ms` (number), `route` (route template, cut to 200 characters; `unknown` if absent) |
| `tick` | The line time only |

### 5.2 Computation (`metrics.ts`)

One `docker logs --since 15m` read per app gives the window (`METRICS_WINDOW_MS` = 15 min).

| Metric | Formula |
| --- | --- |
| Requests per minute | `requests in 15 min / 15` |
| Error rate | `requests with status ≥ 500 / requests` |
| Rate limited | Count of status `429` |
| p50, p95 | Nearest rank: sort the `ms` values; the p-th percentile is the value at rank `ceil(p/100 × n)` |
| Per route | The same numbers per route template. Routes with fewer than 5 requests are pooled into `other`. |
| Heartbeat age | `now − time of newest tick` |
| Heartbeat stale | Age > 3 tick intervals (3 × 30 s = 90 s), or no tick in the window |

An app that has written request lines since Obsy started keeps showing zeros when it is quiet (instead of "no data").
A worker that was silent for the whole window has no tick to find. Obsy uses the `role` from `services.json` first: `worker` means a worker. Only when a container has no role does Obsy look for `worker` in its id or container name. For a silent worker, the page shows "No tick in 15 min".

### 5.3 Caching and sharing

- `collectMetrics(ids)` reads each app through a **shared cache** (`cache.ts`): callers that arrive together share one read, and a finished read is reused for 30 s.
- A failed read is not cached. Its entry is `{ ok: false, error }` for that app only.
- The collector job (every 60 s) and the API route (`/api/logs/metrics`, polled every 15 s by the UI) use the same cache. So the page never adds Docker reads beyond one per app per 30 s.
- Reads go through the same read limiter as `/api/logs`.

## 6. Security of the Docker call

`startDockerLogs()` in `lib/logs/docker.ts` is the only place that starts `docker logs`.

- It refuses any arguments that do not start with `logs`.
- The last argument must be a valid container name (`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$`).
- It uses `spawn` with `shell: false`.
- Times are converted to RFC 3339 before they go into the arguments.

## 7. The Logs page helpers (`lib/logs/view/*`)

| File | Purpose |
| --- | --- |
| `api.ts` | Builds API URLs from the page state |
| `apps.ts` | App list for the selector |
| `filters.ts` | Reads and writes the filters in the page URL (`?container=…&since=…&level=…&q=…&requestId=…&event=…&live=1`) |
| `format.ts` | Formats times, levels and spans (slowest first) |
| `metrics.ts` | Formats the per-route metrics table |
| `tail.ts` | Pure state of the live tail list (cap at 1000, pause, resume) |

They are pure and tested, so the page components stay thin.
