# Collector

The collector is the background part of Obsy. It gathers all data.
There is one collector per process. `instrumentation.ts` starts it.

Source files: `lib/collector/*`.

## 1. Structure

```mermaid
flowchart TB
    subgraph Collector["createCollector() — lib/collector/collector.ts"]
        SCH["Scheduler<br/>scheduler.ts"]
        SNAP["collectSnapshot()"]
        HIST["writeHistory()"]
        LOGM["collectLogMetrics()"]
        MAINT["maintain()"]
        MIN["MinuteAggregator<br/>minute.ts"]
        LIS["listeners (onCycle)"]
    end
    HS["HostSampler<br/>host.ts"]
    CT["collectContainers()<br/>containers.ts + docker.ts"]
    CR["CheckRunner<br/>checks.ts + probe.ts"]
    APPS["mapServicesToApps()<br/>apps.ts"]
    ST[("Store")]
    LS["Log service"]
    SCH -->|15 s| SNAP
    SCH -->|60 s| HIST
    SCH -->|60 s| LOGM
    SCH -->|1 h| MAINT
    SNAP --> APPS
    SNAP --> HS
    SNAP --> CR
    SNAP --> CT
    SNAP --> MIN
    SNAP --> LIS
    HIST --> MIN
    HIST --> ST
    LOGM --> LS
    LOGM --> ST
    MAINT --> ST
    CR --> ST
```

## 2. Jobs and intervals

| Job | Interval | Function | Output |
| --- | --- | --- | --- |
| `snapshot` | 15 s | `collectSnapshot()` | `latest` snapshot, a sample in the `MinuteAggregator`, a `CycleEvent` to listeners |
| `history` | 60 s | `writeHistory()` | `host_samples` and `container_samples` rows |
| `logMetrics` | 60 s | `collectLogMetrics()` | `serviceMetrics` map, `service_metrics` rows |
| `maintenance` | 1 h (and one time at start) | `maintain()` | Roll-ups and pruning (see [Storage](05-storage.md)) |
| checks | per check (default 60 s) | the `CheckRunner` (own timers) | `check_results` rows, the in-memory feed |

The intervals are in `INTERVALS` in `collector.ts`. Tests can change them.

## 3. The scheduler

`createScheduler()` (`scheduler.ts`) is a small job runner.

- Each job has a fixed interval (`setInterval`, `unref`).
- A job never runs twice at the same time. A tick that finds the job running increments `skipped` and does nothing.
- `run(name)` runs a job now, or returns the promise of the run in progress. A failure of the job never makes it reject. It rejects only for an unknown job name.
- A failure is stored in `status().lastError` and logged at most once a minute per job. The log line counts the suppressed failures.
- `status()` gives, per job: runs, failures, skipped, last start, last end, last duration, last success, last error.

## 4. The snapshot job

`collectSnapshot()` does these steps, in this order:

1. **Load the config.** It calls `ensureServicesConfig()` (creation or migration) on each snapshot until that succeeds one time. Then it calls `getServicesConfig()` (cached).
2. **Map apps.** `mapServicesToApps(config)` gives one `AppEntry` per container (see [app ids](03-configuration.md#34-app-ids)).
3. **Read the host.** `host.read()`.
4. **Sync checks.** `checks.sync(config)` starts new checks, restarts changed ones and stops removed ones.
5. **Read containers.** `collectContainers()` with the latest check feed.
6. **Read processes**, only if the UI is active.
7. **Store the snapshot** in `latest` (`DashboardMetrics`).
8. **Add a sample** to the `MinuteAggregator`.
9. **Emit** a `CycleEvent` to every listener (the alert engine).

### 4.1 Host metrics (`host.ts`)

`createHostSampler()` reads these sources. In the container, `OBSY_PROC_PATH=/host/proc` and `OBSY_DISK_PATH=/hostfs` point to the host mounts, so the values are host values, not container values.

| Metric | Source | Method |
| --- | --- | --- |
| CPU % | `<proc>/stat` (first line) | Difference of idle and total jiffies between two readings |
| Cores | `os.cpus()` | |
| Load average | `os.loadavg()[0]` | |
| Memory | `<proc>/meminfo` | `MemTotal - MemAvailable`; falls back to `os` when `/proc` is not available |
| Network rx/tx per second | `<proc>/net/dev` | Byte difference between two readings, all interfaces except loopback |
| Disk | `fs.statfsSync(<disk path>)` | Used and total bytes of the root file system |
| Processes | `<proc>/<pid>/stat`, `status`, `cmdline`; else `ps` | CPU from the difference of process CPU time. Top 8 by CPU plus top 8 by memory. Command lines only for the processes shown. |

The first reading has no baseline. Its `rated` flag is `false`, and the history does not use it.
A process CPU baseline older than 60 s is discarded.

### 4.2 Container metrics (`containers.ts`, `docker.ts`)

All Docker calls use the `docker` CLI through `execFile` (no shell), with a timeout.

| Call | Arguments | Timeout |
| --- | --- | --- |
| Availability | `docker version --format {{.Server.Version}}` | 2.5 s |
| Inspect | `docker inspect --type container --format <INSPECT_FORMAT> -- <all names>` | 5 s |
| Stats | `docker stats --no-stream --format {{json .}} -- <running names>` | 8 s |
| Restart | `docker restart -- <container>` | 30 s |

One `inspect` covers all configured containers. One `stats` covers all running ones.
The inspect format selects only the fields Obsy reads (`Name`, `State`, `RestartCount`, `Config.Image`), so the output is small.
When some containers do not exist, Docker exits with an error but prints the others. Obsy treats this as success with fewer entries.

Status of each app:

```mermaid
flowchart TB
    A{"Docker available?"} -->|no| U["unknown<br/>'Docker is not available'"]
    A -->|yes| B{"container found?"}
    B -->|no| U2["unknown<br/>'Container not found'"]
    B -->|yes| C{"State.Running?"}
    C -->|no| OFF["offline"]
    C -->|yes| D{"Health = unhealthy<br/>or main container's<br/>HTTP check failed?"}
    D -->|yes| DEG["degraded"]
    D -->|no| LIVE["live"]
```

A Docker healthcheck that is still `starting` does not count as unhealthy.
Memory, network and block I/O come from `docker stats` strings such as `"12.3MiB / 192MiB"`. `parseHumanBytes()` converts them.

### 4.3 UI-active mode

Process collection costs more than the rest. Obsy does it only when a person looks.
`getMetrics()` (used by `/api/metrics`) records the request time. The UI counts as active for 60 s after the last request.
If the UI was inactive and the snapshot has no processes, `getMetrics()` runs a snapshot at once, so the Host page does not show an empty table.

## 5. The minute aggregator (`minute.ts`)

See [data flow, section 3](02-data-flow.md#3-from-samples-to-history) for the aggregation rules.

- A sample of a new minute closes the current bucket and moves it to `pending`.
- `drain(now)` also closes the current bucket when `now` is past the end of its minute. Then it returns the finished minutes and clears them.
- If the store is not available, `requeue()` puts rows back.
- At most 2 pending minutes are kept, each time a bucket closes. Older ones are dropped.
- Apps with status `unknown` are skipped. A stopped container records `running = false` and no memory.

## 6. The check runner (`checks.ts`, `probe.ts`)

### 6.1 Scheduling

```mermaid
stateDiagram-v2
    [*] --> Scheduled: sync() adds the check<br/>first run at random in [0, interval)
    Scheduled --> Waiting: timer fires
    Waiting --> Running: slot free (max 4)
    Running --> Recorded: outcome
    Recorded --> Scheduled: next run at start + interval
    Scheduled --> [*]: sync() removes the check
```

| Rule | Detail |
| --- | --- |
| Concurrency | At most 4 checks run at the same time (`MAX_CONCURRENT_CHECKS`). Others wait in a FIFO queue. |
| First run | At a random time within the interval (on start), or within 5 s (a check added later). This spreads the load. |
| Next run | `start of this run + interval`. A slow run does not shift the schedule. |
| Long intervals | A delay above 2^31−1 ms is split into steps, because `setTimeout` cannot wait longer. |
| Change detection | `sync()` compares a JSON signature of all checks. If nothing changed, it does nothing. A changed check restarts but keeps its failure streak. |

### 6.2 HTTP check (`runHttpCheck`)

1. `fetch(url, { method, redirect: "manual", cache: "no-store" })` with an `AbortController` timeout (`check.timeout`, default 5 s).
2. Latency is the time to the response headers.
3. Failure reasons, in this order:
   - status outside `expect.status` (default `[200, 399]`): `HTTP 502 (expected 200–299)`;
   - latency above `expect.maxResponseMs`: `slow: 2400 ms > 2000 ms`;
   - `expect.bodyContains` not found in the first 256 KiB of the body (always a failure for `HEAD`).
4. A network error becomes a short text, for example `ECONNREFUSED`, `DNS lookup failed for api.example.com`, `TLS error: CERT_HAS_EXPIRED` or `timeout after 5 s`.

Redirects are not followed. A `3xx` is a success only when the expected range includes it (the default range does).

### 6.3 TCP check (`runTcpCheck`)

`net.connect(host, port)` with the timeout. Latency is the connect time. The socket closes at once.

### 6.4 TLS certificate

For an `https:` URL, the runner reads the peer certificate with `tls.connect` in parallel with the request.
It caches the expiry date per `host:port` for 6 hours. Concurrent runs share one read. A failed read is not cached.
The TLS read has its own timeout: the check interval, limited to 1–10 s.
`tlsDaysLeft` goes into the feed. The rule "TLS certificate expiring" reads it.

### 6.5 Results and failure streak

Each outcome updates:

- `consecutiveFailures`: 0 after a success, +1 after a failure.
- The in-memory feed entry (`<serviceId>:<checkId>`).
- A pending write to `check_results` (buffer of at most 500 rows while the store is closed). If a store write throws, all pending results are dropped.

After a process restart, the streak would start at 0. Then a check that still fails would show "1 failure" and resolve the "Service down" alert that the engine restored. To prevent this, Obsy looks at the first outcome after start. If it is a failure, Obsy reads the recent rows from `check_results` (`seedStreak`) and continues the streak. If it is a success, no seeding happens later.
Seeding uses the stored rows only when the newest one is recent (within 2 intervals + 60 s). It looks back at most 24 hours and reads at most 1000 rows.

## 7. The log metrics job

`collectLogMetrics()`:

1. Selects the apps to read: containers with role `worker`, and containers of services where `logs.requestMetrics` is not `false`.
2. Calls `getLogService().collectMetrics(ids)` (see [Logs](07-logs.md#5-log-metrics)).
3. `summarizeServiceMetrics()` makes one `ServiceLogMetrics` per service:
   - `reqPerMin`: sum over the containers;
   - `errorRate`: total errors / total requests;
   - `p95Ms`: the highest p95 of the containers;
   - `heartbeatAgeS`: the oldest heartbeat; `heartbeatStale`: true if any worker is stale;
   - `partial`: true if a read failed or stopped early.
4. Writes one `service_metrics` row per service that has request or heartbeat data.

The map is rebuilt from the current config each time, so removed services disappear.

## 8. Public interface

```ts
const collector = getCollector();   // process-wide, not started
startCollector();                   // idempotent

collector.latest();                 // DashboardMetrics | undefined, no side effect
collector.getMetrics();             // for /api/metrics: marks UI active, may collect first
collector.refresh();                // run a snapshot now (or join the running one)
collector.serviceMetrics();         // Map<serviceId, ServiceLogMetrics>
collector.onCycle(listener);        // subscribe to each 15 s cycle; returns unsubscribe
collector.runJob("maintenance");    // run one job now
collector.status();                 // CollectorStatus (jobs, store, config, timestamps)
```

## 9. Container restart (`restart.ts`)

`restartApp(id)`:

1. Returns 403 if `OBSY_DISABLE_RESTART=true`.
2. Resolves the app id to a container from `services.json`. Unknown id: 404. A raw container name is never accepted.
3. Returns 503 if Docker is not available.
4. Runs `docker restart -- <container>` (Docker waits up to 10 s for a clean stop).
5. Returns 500 with Docker's error text on failure.
