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
| `notify/*` | The three notifiers and the Telegram formatting (ack buttons included) |
| `notify/telegram-updates.ts` | The `getUpdates` long poll that receives the ack button taps (section 8.4) |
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
| **fire()** | `insertAlertEvent(firing)`; `upsertAlertState(firing)` | `firing` (unless muted). A new firing is a new, unacknowledged event. |
| **reminder** | `upsertAlertState` (new `last_notified_at`) | `reminder`, critical only, when `repeat` elapsed, not muted and not acknowledged |
| **mute ended while firing** | `upsertAlertState` | `firing` one time (it was never sent), unless it was acknowledged while muted |
| **ack()** (section 5.5) | `ackAlertEvent`; `upsertAlertState` (`acked_at`) for the current incident | none |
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
- An acknowledged firing alert keeps its ack across a restart: `alert_state.acked_at` is loaded with the state, and `acked_by` is read from the event row. It still gets no reminders.

### 5.5 Acknowledgements

An acknowledgement (ack) means "someone has seen this". It does not change the state of an alert, and it does not stop a resolve.

| Rule | Detail |
| --- | --- |
| Ways to ack | The **✅ Ack** and **✅ Ack all** buttons in Telegram (section 8.2), or the **Acknowledge** button on the Alerts page (`POST /api/alerts/events/:id/ack`). Both call `engine.ack(eventId, { by, source })`. |
| First ack wins | A second ack returns `changed: false`. The first `ackedBy` and `ackedAt` are kept. |
| Reminders | An acknowledged firing alert gets no more `reminder` notifications. |
| Resolve | It still resolves, and sends its `resolved` message when a `firing` was sent and `notifyResolved` is on. |
| Mute | An ack during a mute means no announcement when the mute ends. |
| Test and resolved events | They can be acked too, for the record. Only the current incident of a firing alert changes `alert_state`. Test events never do. |
| New firing | A new firing of the same rule and target gets a new `since`, so a new event id. It is not acked and it gets reminders again. |
| Listeners | `onAck(listener)` is called after every changed ack, whatever its source. The runtime uses it to edit the Telegram messages after a web ack. |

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
| Formatting | `format.ts`: one message per batch, at most 4096 characters, HTML-escaped. Each alert starts with a dot for its severity: 🔴 critical, 🟡 warning, 🔵 info (🔁 for a reminder, ✅ for resolved). Times in `OBSY_TIMEZONE` (default `Europe/Berlin`). A link line when `OBSY_PUBLIC_URL` is set. AI events have a 🤖 prefix. |
| Rate limit | On HTTP 429 with `retry_after` ≤ 60 s, it waits and tries again. Longer: it throws, and the queue retries. |
| Quiet hours | Inside the window, non-critical, non-test items are **held** (at most 100). A `resolved` item removes its held `firing` and goes to a "resolved overnight" list. A timer (re-checked at least every 30 min, safe across DST changes) sends one summary at the end of the window. |
| Errors | The token never appears in an error message. A 4xx answer (except 429) is logged and dropped, with no retry. For a test message, it throws, so the Settings page shows the error. |
| Ack buttons | A firing, reminder or test message has one **✅ Ack** row per alert (at most 20 rows; the rest are covered by **✅ Ack all**). **✅ Ack all** shows when there are 2 or more events. The button text is plain text, the `callback_data` holds the event id. |
| Acked messages | After an ack the message is edited: the acked alert's dot turns 🟠, its button goes, and a line "👀 Acknowledged by … at …" is added. This also happens after an ack from the web UI. A later resolved message (✅) is a separate reply, so the acked message keeps its 🟠. The message ids are stored in `telegram_messages` (`link`/`forEvent`); the text, keyboard and each alert's line are stored in `telegram_message_texts` (`saveText`/`text`), so the edit also works after a restart. |
| Resolved replies | A `resolved` message replies under the original message when it has no buttons, so the chat shows the relation. |
| Status | `configured`, `enabled`, masked chat id (`…4321`), last sent, last error, held count, and the `updates` part (section 8.4). `verify()` calls `getMe` for the bot name. |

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

### 8.4 Telegram updates (`telegram-updates.ts`)

Obsy receives the ack button taps itself. It long-polls the Bot API `getUpdates`, so it needs no public URL and no webhook. Only outgoing HTTPS is needed.

| Item | Detail |
| --- | --- |
| Poll | `getUpdates` with `timeout` 25 s, `allowed_updates: ["callback_query"]`, request timeout 35 s. The first poll after start uses `timeout` 0 s, so it only collects the backlog. The next poll starts when the answer arrives. Each update is confirmed with the `offset` of the next poll. |
| Who may tap | Only taps from the chat `TELEGRAM_CHAT_ID`. Optional `TELEGRAM_ALLOWED_USER_IDS` (comma-separated numeric Telegram user ids): unset or blank means anyone in the chat; set with no valid id means nobody. Other taps get the answer "Not allowed" and no ack. |
| Stale taps | On the first poll after start, a tap on a message older than 10 minutes (`BACKLOG_MAX_AGE_MS`) is not acked. It gets the answer "Expired, tap again". Tap the button of a new message instead. |
| Ack | The tap calls `engine.ack(eventId, { by, source: "telegram" })`. `by` is `@username` when the user has one, else the first name, else the numeric user id, else `someone`. The button is answered with a short text, and the message is edited as in section 8.2. |
| 409 Conflict | A webhook is set for the bot, or another process polls the same token. The poller logs it, waits 60 s (`CONFLICT_RETRY_MS`) and tries again. Fix: delete the webhook (Bot API `deleteWebhook`), or stop the other poller, or use a separate bot. |
| 401 | The token is refused. Polling stops until obsy restarts, and the ack buttons do not work. |
| 429 | Waits `retry_after` (at most 60 s). |
| Other errors | Backoff from 1 s, up to 60 s. The error is shown in the `updates` status. |
| Status | The `updates` part of the Telegram status on the Settings page: running state, last poll, last error. |

Operations steps are in [deployment and operations, section 4.1](11-deployment-and-operations.md#41-telegram-bot-and-the-updates-poller).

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
- Test events (`test = 1`, section 10) do not count toward the limit of 10 new AI events per hour.

## 10. Test alerts

`engine.test(request)` (used by `POST /api/alerts/test`) sends a test alert to every notifier at once, with one attempt each (`queue.deliverNow()`, no grouping window).
It also records the alert in `alert_events` with `test = 1` and an id `test-<12 hex>`.
It returns `{ kind, eventId, stored, results, telegram }`: one result per notifier (`{ notifier, ok, error? }`).

| Kind | Request | What it sends |
| --- | --- | --- |
| Generic firing (default) | `{}` | A critical fake "Host RAM 93.4 %" alert |
| Rule-based firing | `{ ruleId, target? }` | The real rule's name, target label, metric, unit and threshold. The value is just past the threshold. `target` defaults to the rule's first instance. |
| AI-style firing | `{ source: "ai", target? }` | An event like `POST /api/alerts/events`, with the 🤖 prefix. `target` is `host` (default) or a service id. |
| Resolved | `{ kind: "resolved", eventId }` | Resolves an unresolved test event and sends its resolved message |

`severity` (`info`, `warning`, `critical`) overrides the rule's or the default severity for any kind.

Rules:

- A test never changes `alert_state`, never touches the tracked incidents, and never mutes or acks a real alert.
- Quiet hours do not hold test items.
- When `obsy.db` is not available, the test is still delivered, with `stored: false` and no history row.
- Errors: an unknown rule or target, a `resolved` for an event that is not a test, or one that is already resolved, give `400`. An unknown `eventId` gives `404`.
- `503` (`rules-not-loaded`): while the first rule check has not run yet (within 15 s of start), a rule-based test, and an AI-style test whose `target` is a service id, give `503`. The host AI-style test does not need the rules.
- `503` (`store-unavailable`): a `kind: "resolved"` test while obsy.db is unavailable.
- Test rows show in the history with a **Test** badge. They can be hidden with the **Show tests** toggle, or with `test=exclude` on the API.
