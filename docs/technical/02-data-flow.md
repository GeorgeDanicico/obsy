# Data flow

This document follows the data from its source to the screen, to the database and to Telegram.
It connects the modules that the other documents describe one by one.

## 1. Overview

```mermaid
flowchart LR
    subgraph Sources
        P["/proc + statfs"]
        DI["docker inspect"]
        DS["docker stats"]
        DL["docker logs --since 15m"]
        HC["HTTP / TCP checks"]
    end
    subgraph Collector["Collector jobs"]
        J1["snapshot<br/>every 15 s"]
        J2["history<br/>every 60 s"]
        J3["logMetrics<br/>every 60 s"]
        J4["maintenance<br/>every 1 h"]
        CR["check runner<br/>per check interval"]
    end
    subgraph Memory["In memory"]
        SNAP["latest snapshot<br/>(DashboardMetrics)"]
        MIN["MinuteAggregator"]
        SM["serviceMetrics"]
        FEED["check result feed"]
    end
    subgraph DB["obsy.db"]
        T1[(host_samples<br/>container_samples)]
        T2[(service_metrics)]
        T3[(check_results)]
        T4[(alert_events<br/>alert_state)]
        T5[(*_hourly)]
    end
    P --> J1
    DI --> J1
    DS --> J1
    FEED --> J1
    J1 --> SNAP
    J1 --> MIN
    MIN --> J2 --> T1
    DL --> J3 --> SM
    J3 --> T2
    HC --> CR --> FEED
    CR --> T3
    J4 -->|roll up, prune| T5
    J1 -->|CycleEvent| AE["Alert engine"]
    SNAP --> AE
    SM --> AE
    FEED --> AE
    AE --> T4
    AE --> NQ["Notification queue"] --> Out["Log · Telegram · Webhook"]
```

## 2. One collector cycle (every 15 seconds)

```mermaid
sequenceDiagram
    autonumber
    participant S as Scheduler
    participant C as collectSnapshot()
    participant CF as services.json (cached)
    participant H as HostSampler
    participant CR as CheckRunner
    participant D as Docker CLI
    participant M as MinuteAggregator
    participant AE as Alert engine
    S->>C: tick "snapshot"
    C->>CF: getServicesConfig() (stat, reload if changed)
    C->>C: mapServicesToApps(config) → app ids
    C->>H: read() → CPU, RAM, disk, net, load
    C->>CR: sync(config) → start/stop/restart checks
    C->>D: docker inspect ‹all names›
    C->>D: docker stats --no-stream ‹running names›
    C->>C: appMetrics(): live / degraded / offline / unknown
    opt UI active (a /api/metrics request in the last 60 s)
        C->>H: processes() → top CPU and memory
    end
    C->>C: latest = DashboardMetrics
    C->>M: add(ts, system, apps)
    C->>AE: emit(CycleEvent {snapshot, serviceMetrics, config, checks})
    AE->>AE: evaluate every enabled rule instance
```

The cycle reads the config every time. A change in `services.json` takes effect at the next cycle, at the latest after 15 seconds.

## 3. From samples to history

The snapshot job samples every 15 seconds. The database stores 1 row per minute.
The `MinuteAggregator` makes the 1-minute rows. It keeps running sums only, never the samples.

```mermaid
flowchart LR
    s1["15 s sample"] --> B
    s2["15 s sample"] --> B
    s3["15 s sample"] --> B
    s4["15 s sample"] --> B
    B["Bucket of minute N<br/>sums: cpu, net, load<br/>last: mem, disk"] -->|"sample of minute N+1 or drain() closes it"| P["pending rows<br/>(max 2)"]
    P -->|"history job, every 60 s"| DB[(host_samples<br/>container_samples)]
    DB -->|"maintenance, hourly<br/>rows older than 7 days"| HR[(host_hourly<br/>container_hourly)]
    HR -->|"older than 90 days"| X((deleted))
```

| Value | Aggregation in the minute |
| --- | --- |
| Host CPU, network rx/tx, load | Average of the samples |
| Host memory, disk | The last sample |
| Container CPU | Average of the samples where the container ran with stats |
| Container memory, limit | The last sample while running; null when stopped |
| Container running | The last state |
| Container restarts | The last restart count |

The first host reading has no baseline (CPU and network are rates). Obsy does not write it to history.
Containers with the status `unknown` (for example while Docker is down) are skipped.
The history job calls `drain(now)`. It also closes the current bucket when `now` is past the end of its minute.

## 4. Log metrics (every 60 seconds)

```mermaid
sequenceDiagram
    autonumber
    participant J as logMetrics job
    participant LS as Log service
    participant D as docker logs
    participant DB as obsy.db
    J->>J: select apps: role = worker, or requestMetrics ≠ false
    J->>LS: collectMetrics(appIds)
    loop for each app (max 2 reads at the same time, 8 more wait up to 15 s, cache 30 s)
        LS->>D: docker logs --timestamps --since ‹time 15 min ago› ‹container›
        D-->>LS: lines
        LS->>LS: parse JSON, count "request" and "tick" events
    end
    LS-->>J: per-app metrics
    J->>J: summarizeServiceMetrics(): one row per service
    J->>DB: insert service_metrics rows
```

Per service, Obsy adds the request counts of all containers, takes the highest p95, and the oldest heartbeat.

## 5. Checks (per check interval)

Each check has its own timer. The check runner runs at most 4 checks at the same time.

```mermaid
flowchart LR
    T["timer of check<br/>(interval, default 60 s)"] --> A{"slot free?<br/>(max 4)"}
    A -->|yes| R["runHttpCheck / runTcpCheck"]
    A -->|no| W["wait in queue"] --> R
    R --> TLS["https: read certificate<br/>(at most every 6 h per host)"]
    R --> REC["record(): ok, latency, status, error,<br/>consecutiveFailures, tlsDaysLeft"]
    REC --> FEED["in-memory feed<br/>key serviceId:checkId"]
    REC --> DB[(check_results)]
    REC --> T
```

Two consumers read the feed:

1. The snapshot job. A running main container is "degraded" when the first HTTP check of its service failed, or when its Docker healthcheck is "unhealthy". Otherwise it is "live".
2. The alert engine. It reads `check.ok`, `check.consecutive_failures`, `check.latency_ms`, `check.tls_days_left`.

## 6. From a cycle to a Telegram message

```mermaid
flowchart LR
    CE["CycleEvent"] --> OB["observeCycle()<br/>→ MetricInput"]
    OB --> RM["readMetric() for each instance"]
    RM --> ST["step(): state machine"]
    ST -->|fire / resolve / remind| EV[(alert_events<br/>alert_state)]
    ST -->|notification| Q["queue: 10 s window"]
    Q --> LN["LogNotifier"]
    Q --> TN["TelegramNotifier<br/>(quiet hours, HTML)"]
    Q --> WN["WebhookNotifier<br/>(HMAC signed if a secret is set)"]
    TN --> TG["api.telegram.org"]
    WN --> RCV["receiver URL"]
```

The [alert engine document](06-alert-engine.md) explains each step.

## 7. From the database to the screen

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser (usePolling)
    participant R as /api/status
    participant C as Collector
    participant DB as obsy.db
    loop every 15 s while the tab is visible
        B->>R: GET /api/status
        R->>C: latest snapshot, serviceMetrics, status
        R->>DB: host history 24 h (96 points)
        R->>DB: per service: latest check results, uptime 24h/7d/30d, 90 uptime bars, response time 24 h
        R->>DB: last 10 alert events
        R-->>B: StatusResponse JSON
    end
```

| Endpoint | Source | Cost |
| --- | --- | --- |
| `/api/metrics` | The in-memory snapshot | Almost none. It also marks the UI as active, so that the next cycles collect processes. |
| `/api/status` | Snapshot + SQLite queries | A few small queries per service |
| `/api/history` | SQLite (raw rows and hourly roll-ups) | One grouped query |
| `/api/logs` | `docker logs` on request | Limited: 2 reads at the same time |

## 8. From a UI edit to the running system

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant API as /api/services/*
    participant L as services lock
    participant F as ConfigFile (services.json)
    participant C as Collector
    participant CR as Check runner
    participant AE as Alert engine
    B->>API: PUT /api/services/web (x-obsy-action, If-Match)
    API->>API: write guard, If-Match present?
    API->>L: withServicesLock()
    L->>F: get() latest. Stop with 409 if the file on disk is invalid
    L->>L: compare version (409 on conflict)
    L->>L: mutate + validate
    L->>F: save(): backup, atomic write, update cache
    API-->>B: 200 {service, version}
    C->>F: next cycle: get() → new config
    C->>CR: sync(): restart the changed checks
    C->>AE: CycleEvent with the new config
    AE->>AE: expand rules again, removed targets resolve quietly
```
