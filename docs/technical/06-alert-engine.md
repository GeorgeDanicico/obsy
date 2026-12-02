# Alert engine

The alert engine turns the collector data into alerts and notifications.
For the business rules in plain words, read [business: alerting](../business/04-alerting.md).

Source files: `lib/alerts/*`.

## 1. Structure

```mermaid
flowchart TB
    subgraph Runtime["AlertRuntime — runtime.ts (one per process)"]
        direction TB
        CFG["getAlertsConfig()<br/>config.ts"]
        EXP["expandRules()<br/>rules.ts + defaults.ts"]
        OBS["observeCycle() / readMetric()<br/>metrics.ts"]
        ENG["createAlertEngine()<br/>engine.ts — state machine"]
        Q["createNotificationQueue()<br/>queue.ts"]
        LN["LogNotifier<br/>notify/log.ts"]
        TN["TelegramNotifier<br/>notify/telegram.ts + format.ts"]
        WN["WebhookNotifier<br/>notify/webhook.ts"]
    end
    COL["Collector.onCycle"] --> ENG
    CFG --> ENG
    ENG --> EXP
    ENG --> OBS
    ENG --> Q
    Q --> LN
    Q --> TN
    Q --> WN
    ENG <--> DB[("alert_state<br/>alert_events")]
    AI["POST /api/alerts/events<br/>ai-events.ts"] --> DB
    AI --> Q
```

| File | Responsibility |
| --- | --- |
| `types.ts` | `Severity`, `Comparison`, `AlertNotification`, the `Notifier` interface |
| `defaults.ts` | The 12 default rules (`DEFAULT_RULES`) |
| `metrics.ts` | The metric catalogue (`METRICS`) and the readers (`readMetric`) |
| `rules.ts` | Expansion of rules into instances; overrides; mutes |
| `config.ts` | `alerts.json` types, validation, defaults, file store |
| `edit.ts` | Pure edits of `alerts.json` for the API |
| `engine.ts` | The state machine, persistence, active alerts, rule views, test sends |
| `queue.ts` | Grouping window, per-notifier order, retries |
| `notify/*` | The three notifiers and the Telegram formatting |
| `ai-events.ts` | The `POST /api/alerts/events` handler |
| `integrations.ts` | What Settings shows about tokens and the webhook (booleans only) |
| `verify-cache.ts` | Caches the Telegram `getMe` call (at most once per 10 minutes) |
| `runtime.ts` | Wires everything and subscribes to the collector |

## 2. Wiring

`startAlertEngine(collector)` (from `instrumentation.ts`):

1. Makes the notifiers: `LogNotifier`, `TelegramNotifier`, `WebhookNotifier`.
2. Makes the queue with these notifiers.
3. Makes the engine with the queue and `openStore`.
4. Calls `engine.load()`: opens `obsy.db` and loads `alert_state`.
5. Subscribes to `collector.onCycle`. On each cycle, it reads `alerts.json` (cached; last valid version on error) and calls `engine.evaluate(event, config)`.

## 3. Metrics

A rule watches one metric. The catalogue is fixed (`METRIC_IDS`). Each metric has a **scope**: the kind of target it applies to.

| Metric | Scope | Unit | Hysteresis | Needs Docker | Reader |
| --- | --- | --- | --- | --- | --- |
| `host.cpu.percent` | host | % | 2 | no | `snapshot.system.cpuPercent` |
| `host.memory.percent` | host | % | 2 | no | `memoryPercent` (unknown if total is 0) |
| `host.disk.percent` | host | % | 1 | no | `diskUsed / diskTotal` |
| `host.load1` | host | — | 0.2 | no | `loadAverage` |
| `docker.available` | host | 0/1 | — | no | `snapshot.dockerAvailable` |
| `container.running` | container | 0/1 | — | yes | status `live` or `degraded` |
| `container.up` | container | 0/1 | — | yes | running and health ≠ `unhealthy` |
| `container.memory.percent_of_limit` | container | % | 2 | yes | `memory / limit`; unknown if stopped, if no limit, or if the limit is ≥ 98 % of host RAM (no real limit) |
| `container.cpu.percent` | container | % | 2 | yes | `cpuPercent` |
| `container.restarts_10m` | container | — | — | yes | Sum of `RestartCount` increases over 10 min (`RestartHistory`) |
| `check.ok` | check | 0/1 | — | no | Latest result |
| `check.consecutive_failures` | check | — | — | no | Latest result |
| `check.latency_ms` | check | ms | 100 | no | Latest result |
| `check.tls_days_left` | check | days | — | no | Latest result |
| `service.error_rate` | service | % | 1 | yes | `errorRate × 100`; **not eligible** below 20 requests |
| `service.p95_ms` | service | ms | 50 | yes | `p95Ms` |
| `service.heartbeat_age_s` | service* | s | — | yes | `heartbeatAgeS` plus the time since the log read. When `heartbeatStale` is set and the age is unknown, it gives 900 s. *The default rule uses container scope (workers) |

Rules for data that is missing or old:

- A reader returns `undefined` when the value is unknown. **An unknown value never changes the state** of an instance.
- Check results older than 10 minutes are unknown.
- Service log metrics older than 5 minutes are unknown.
- When Docker is not available, every metric with "Needs Docker" is unknown.
- A reading can be "not eligible" (for example error rate with fewer than 20 requests). Then the condition is false.

## 4. Rule expansion

`expandRules(services, resolvedConfig, hostname)` turns rules into **instances**: one per (rule, target).

```mermaid
flowchart LR
    DR["DEFAULT_RULES (12)"] --> B["build()"]
    CR["alerts.json rules[]"] --> B
    OV["alerts.json overrides[]"] --> B
    SV["services.json"] --> T["targetsFor(scope, filter)"]
    B --> T
    T --> I["RuleInstance<br/>key = 'ruleId target'"]
```

Targets per scope:

| Scope | Target id | Label | Link |
| --- | --- | --- | --- |
| host | `host` | `Host (<hostname>)` | `/host` |
| service | `<serviceId>` | Service name | `/services/<id>` |
| container | `<serviceId>:<containerName>` | App name (for example "Expense Tracker worker") | `/services/<id>` |
| check | `<serviceId>:<checkId>` (`<serviceId>:check-<checkId>` if a container has the same name) | `<Service> · check <id>` | `/services/<id>` |

Filters in the default rules limit targets:

| Rule | Filter |
| --- | --- |
| `heartbeat-lost` | Containers with role `worker` |
| `error-rate` | Services that have containers |
| `tls-expiry` | HTTP checks with an `https:` URL |

A rule can have more than one **part**. "Service down" has two: `container.up < 1` for 15 s (container scope) and `check.consecutive_failures > 1` (check scope). Each part makes its own instances.

### 4.1 Overrides

`applyOverrides(ruleId, serviceOrHost, base, config, thresholdEditable)` applies the overrides in this order:

1. Overrides without `service` (rule-wide).
2. Overrides with `service` equal to the target's service (or `host` for host rules).

A later override wins. `threshold` is ignored for rules with a fixed threshold (`service-down`, `docker-unreachable`).
When `defaults` is `false`, all default rules start disabled. An override with `enabled: true` can turn one on again.

### 4.2 Caching

The engine expands again only when the services config object, the alerts config object, or the hostname changed (identity check).
The config store returns the same frozen object while the file does not change, so most cycles reuse the expansion.

## 5. The state machine

### 5.1 States and transitions

```mermaid
stateDiagram-v2
    direction LR
    [*] --> OK
    OK --> PENDING: condition true<br/>(forMs > 2 s)
    OK --> FIRING: condition true<br/>(forMs ≤ 2 s) → fire()
    PENDING --> OK: condition false<br/>delete alert_state
    PENDING --> PENDING: true, but at − since less than forMs − 2 s<br/>(gap > 2 min or clock back → since = at)
    PENDING --> FIRING: true and at − since ≥ forMs − 2 s<br/>fire()
    FIRING --> FIRING: true → falseCount = 0<br/>reminder if critical and repeat elapsed
    FIRING --> FIRING: false, falseCount less than 2
    FIRING --> OK: false 2× in a row → resolve()
    note right of FIRING
        Condition for a firing instance
        uses the hysteresis margin:
        above → value > threshold − margin
        below → value less than threshold + margin
    end note
```

`step(instance, reading, at)` does one evaluation:

| Constant | Value | Purpose |
| --- | --- | --- |
| `RESOLVE_AFTER_FALSE` | 2 | False evaluations in a row that resolve a firing alert |
| `FOR_SLACK_MS` | 2 s | A `15s` "for" fires on the second 15 s cycle despite timer jitter |
| `MAX_PENDING_GAP_MS` | 2 min | After a gap in the data, a PENDING alert starts its "for" again |
| `STORE_RETRY_MS` | 5 min | Retry interval to open `obsy.db` |

### 5.2 Actions

| Action | Database | Notification |
| --- | --- | --- |
| **OK → PENDING** | `upsertAlertState(pending)` | none |
| **PENDING → OK** | `deleteAlertState` | none |
| **fire()** | `insertAlertEvent(firing)`; `upsertAlertState(firing)` | `firing` (unless muted) |
| **reminder** | `upsertAlertState` (new `last_notified_at`) | `reminder`, critical only, when `repeat` elapsed and not muted |
| **mute ended while firing** | `upsertAlertState` | `firing` one time (it was never sent) |
| **resolve()** | `resolveAlertEvent`; `deleteAlertState` | `resolved`, if a `firing` was sent, `notifyResolved` is on, and not muted |

`notifyResolved` and `repeat` are in `channels.telegram`, but the engine reads them before it queues a notification. So they apply to every notifier: log, Telegram and webhook. `TelegramNotifier` does not read them.
| **target removed / rule disabled** | `resolveAlertEvent`; `deleteAlertState` | none ("resolve quietly") |

The event id is `sha1(ruleId \n target \n since)`, first 20 hex characters.
It is deterministic, so the engine can compute it again after a restart.

### 5.3 One evaluation

```mermaid
flowchart TB
    S["evaluate(event, alertsConfig)"] --> ES["ensureStore()<br/>(load alert_state once)"]
    ES --> EX["expand() (cached)"]
    EX --> OB["observeCycle(): index apps,<br/>record restart counts"]
    OB --> CBC["coveredByContainer =<br/>servicesDownByContainer()"]
    CBC --> L{"for each enabled instance"}
    L --> R["reading = readMetric()"]
    R --> U{"reading unknown, or<br/>needs Docker and Docker down?"}
    U -->|yes| L
    U -->|no| SD{"service-down on a check<br/>of a service in coveredByContainer?"}
    SD -->|yes, skip| L
    SD -->|no| ST["step()"]
    ST --> L
    L -->|done| RQ["resolve quietly: tracked keys whose<br/>instance is gone or disabled"]
```

**One outage, one alert.** `servicesDownByContainer()` lists services that have a container that is not up, or all container services when Docker is down.
For these services, the "Service down" instances on **checks** keep their state. The container instance (or "Docker unreachable") reports the outage alone.

**Docker unreachable.** When Docker is down, the engine skips every metric marked `needsDocker` (container and service-log metrics). So no container or service-log alert changes state. Host rules, `docker.available` and check rules still work. One exception: the check part of the default "Service down" rule holds its state for a service that has containers, because the container part covers the outage.

An enabled instance with an unknown reading stays live. It keeps its state. Only instances that are gone from the config or disabled resolve quietly.

### 5.4 Persistence and restart

```mermaid
sequenceDiagram
    autonumber
    participant E as Engine (new process)
    participant DB as alert_state
    participant Q as Queue
    E->>DB: getAlertStates()
    DB-->>E: [{rule, target, state: firing, since, lastNotifiedAt}]
    E->>E: tracked[key] = {firing, eventId = sha1(rule, target, since), seenAt: null}
    Note over E: No new "firing" message (lastNotifiedAt is set)
    E->>E: next cycle: condition still true → stays FIRING
    E->>E: or false 2× → resolve() → "resolved" message
```

- A PENDING state loaded from the store restarts its "for" (`seenAt` is null), because one sample after a gap does not prove the condition held during the gap.
- If the store was closed for some time, the tracked states in memory are written when it opens. But `alert_events` rows of alerts that fired or resolved while it was closed are lost: the engine does not queue those writes.
- On open, rows in `alert_state` for keys that are not in memory are also loaded back.
- Write errors are logged at most once a minute. The engine continues in memory.

## 6. Mutes

`isMuted(instance, mutes, services, now, startedAt)` is true when:

- the service has `alerts.mute: true` in `services.json`, or
- a mute in `alerts.json` covers it: `rule` matches (or absent), `service` matches (or absent; `host` for host rules), and
  - `until` is in the future, or
  - `until` is `null` and `createdAt` is absent (until removed), or
  - `until` is `null` and the episode started at or before `createdAt` ("until resolved").

A mute suppresses notifications only. The state machine and `alert_events` work normally.
Mutes and `notifyResolved` do not apply to AI events.
`pruneMutes()` removes expired mutes when the API writes `alerts.json`.

## 7. The notification queue

```mermaid
sequenceDiagram
    autonumber
    participant E as Engine
    participant Q as Queue
    participant B as Backlog (per notifier)
    participant N as Notifier
    E->>Q: push(n1)
    Note over Q: open 10 s window
    E->>Q: push(n2)
    Q->>Q: window closes → batch [n1, n2]
    Q->>B: append batch to each notifier's backlog
    alt notifier idle
        B->>N: deliver([n1, n2])
        N-->>B: error
        B->>B: sleep 5 s (then 30 s, 2 m, 5 m, 10 m, 15 m, 30 m)
        Note over B: items that arrived meanwhile join the retry
        B->>N: deliver([n1, n2, n3])
        N-->>B: ok
    else notifier busy
        Note over B: items wait, they go out after or with the batch in flight
    end
```

| Constant | Value |
| --- | --- |
| `GROUP_WINDOW_MS` | 10 s |
| `RETRY_DELAYS_MS` | 5 s, 30 s, 2 min, 5 min, 10 min, 15 min, 30 min (about one hour) |
| `MAX_BACKLOG` | 200 per notifier (the oldest are dropped) |

Properties:

- Each notifier is independent. A Telegram failure does not delay the webhook.
- Each notifier receives its batches in order, one at a time. A `resolved` never overtakes its `firing`.
- `deliverNow()` (test sends) skips the window and tries each notifier one time.
- `push()` never blocks the engine.

## 8. Notifiers

All notifiers implement `Notifier { name; deliver(batch): Promise<void> }`. `deliver` throws to request a retry.

### 8.1 `LogNotifier`

Writes one line per notification to the server log, for example `FIRING · critical · service-down@expense-tracker:expense-tracker-web · Expense Tracker is not running · event 9f1c… · /services/expense-tracker`. It never fails.

### 8.2 `TelegramNotifier`

| Item | Detail |
| --- | --- |
| Credentials | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` from the environment. Missing: skip (logged once). |
| Channel settings | `channels.telegram` from `alerts.json`: `enabled` and `quietHours`. (`notifyResolved` and `repeat` are also there, but the engine applies them to all notifiers.) |
| API | `POST <base>/bot<token>/sendMessage` with `parse_mode: HTML`, `disable_web_page_preview: true`. Base: `OBSY_TELEGRAM_API_BASE` or `https://api.telegram.org`. Timeout 10 s. |
| Formatting | `format.ts`: one message per batch, at most 4096 characters, HTML-escaped. Times in `OBSY_TIMEZONE` (default `Europe/Berlin`). A link line when `OBSY_PUBLIC_URL` is set. AI events have a 🤖 prefix. |
| Rate limit | On HTTP 429 with `retry_after` ≤ 60 s, it waits and tries again. Longer: it throws, and the queue retries. |
| Quiet hours | Inside the window, non-critical, non-test items are **held** (at most 100). A `resolved` item removes its held `firing` and goes to a "resolved overnight" list. A timer (re-checked at least every 30 min, safe across DST changes) sends one summary at the end of the window. |
| Errors | The token never appears in an error message. A 4xx answer (except 429) is logged and dropped, with no retry. For a test message, it throws, so the Settings page shows the error. |
| Status | `configured`, `enabled`, masked chat id (`…4321`), last sent, last error, held count. `verify()` calls `getMe` for the bot name. |

### 8.3 `WebhookNotifier`

| Item | Detail |
| --- | --- |
| Config | `channels.webhook` (`enabled`, `url`, `events`, `timeoutMs`). |
| Filter | Only the kinds in `events` (default `firing`, `resolved`). |
| Request | One `POST` per batch, `content-type: application/json`, `user-agent: obsy-webhook/1`, redirects not followed. |
| Signature | `x-obsy-timestamp: <unix s>` is always sent. With `OBSY_WEBHOOK_SECRET`, Obsy also sends `x-obsy-signature: sha256=<hex HMAC-SHA256 of "${timestamp}.${rawBody}">`. Without it: unsigned (Settings warns). |
| Retry | 2xx: success. 5xx, 408, 429, network error: throw (the queue retries). Other 3xx and 4xx: logged and dropped. |
| Redaction | Errors and the Settings page show the URL origin only. |

The payload format is in [AI monitoring hooks](../ai-monitoring.md#webhook-payload).

## 9. AI events (`ai-events.ts`)

`POST /api/alerts/events` lets an agent raise its own alert.

```mermaid
flowchart TB
    A["request"] --> T{"Bearer = OBSY_AI_TOKEN?"}
    T -->|no| E401["401"]
    T -->|yes| S{"body ≤ 16 KiB?"}
    S -->|no| E413["413"]
    S -->|yes| J{"JSON object?"}
    J -->|no| E400["400"]
    J -->|yes| V{"fields valid?<br/>serviceId known?"}
    V -->|no| E422["422 {errors}"]
    V -->|yes| R{"resolve: true?"}
    R -->|yes| F{"open AI event with<br/>this dedupeKey?"}
    F -->|none| E404["404"]
    F -->|several services| E409["409"]
    F -->|one| RS["resolveAlertEvent + 'resolved' notification → 200"]
    R -->|no| D{"dedupeKey already firing?"}
    D -->|yes| DD["200 {deduplicated: true}<br/>no notification"]
    D -->|no| RL{"fewer than 10 new AI events<br/>in the last hour?"}
    RL -->|no| E429["429 + Retry-After"]
    RL -->|yes| NEW["insertAlertEvent(source: ai, rule: ai)<br/>+ 'firing' notification → 201"]
```

- The target is `host:ai:<key>` or `<serviceId>:ai:<key>` (just `host` or `<serviceId>` without a `dedupeKey`). The stored message is `title` + newline + `message`.
- Title: 1–120 characters, one line, no control or bidi characters. Message: 1–2000 characters; newline and tab are allowed.
- AI events never resolve automatically. They do not use `alert_state`.

## 10. Test notifications

`engine.test(kind)` builds a fake critical "Host RAM 93.4 %" notification with `test: true` and calls `queue.deliverNow()`.
It returns one result per notifier: `{ notifier, ok, error? }`. Quiet hours do not hold test items.
