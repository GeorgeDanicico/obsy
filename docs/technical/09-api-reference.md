# HTTP API reference

This document lists every endpoint under `/api`, its guard, its parameters and its answer.
All route handlers are in `app/api/**/route.ts`. They run in the Node.js runtime (`export const runtime = "nodejs"`) and are dynamic (no caching).
Most JSON answers carry `Cache-Control: no-store`. Exceptions: the errors of the guards, the answers of the restart route except success, and the `503` of `/api/metrics`.

## 1. Endpoint map

```mermaid
flowchart LR
    subgraph Read["Read guard (browser, or Bearer OBSY_API_TOKEN)"]
        status["GET /api/status"]
        metrics["GET /api/metrics"]
        history["GET /api/history"]
        logs["GET /api/logs"]
        stream["GET /api/logs/stream"]
        lmetrics["GET /api/logs/metrics"]
        alerts["GET /api/alerts"]
        events["GET /api/alerts/events"]
    end
    subgraph Browser["Browser only (any Authorization → 403)"]
        settings["GET /api/settings"]
        services["GET /api/services"]
        discover["GET /api/services/discover"]
        validate["POST /api/services/validate"]
    end
    subgraph Write["Write guard (x-obsy-action, no bearer, owner login)"]
        svcw["POST/PUT/DELETE /api/services/**"]
        alw["PUT /api/alerts/config<br/>POST /api/alerts/rules<br/>DELETE /api/alerts/rules/:id<br/>POST /api/alerts/rules/:id/override<br/>POST/DELETE /api/alerts/mutes<br/>POST /api/alerts/test<br/>POST /api/alerts/events/:id/ack"]
        tg["PUT /api/settings/telegram"]
        rs["POST /api/apps/:id/restart"]
    end
    subgraph AI["Bearer OBSY_AI_TOKEN only"]
        aie["POST /api/alerts/events"]
    end
```

## 2. Access guards

All guards are in `lib/auth.ts`. The test `app/api/route-access.test.ts` checks that each route module uses the correct guard.

### 2.1 `checkReadAccess(request)`

```mermaid
flowchart LR
    A{"Authorization header?"} -->|no| OK["pass (browser on the tailnet)"]
    A -->|yes| B{"Bearer token = OBSY_API_TOKEN?<br/>(constant time)"}
    B -->|yes| OK2["pass"]
    B -->|no, or OBSY_API_TOKEN not set| E["401 + WWW-Authenticate: Bearer"]
```

### 2.2 `rejectBearer(request)`

Any `Authorization` header → `403 "This endpoint is not available to API tokens"`.
For data that tokens must not see: settings, the service configuration, discovery.

### 2.3 `checkWriteAccess(request, action)`

```mermaid
flowchart LR
    A{"Authorization header?"} -->|yes| E1["403 'API tokens are read-only'"]
    A -->|no| B{"x-obsy-action = action?"}
    B -->|no| E2["400 'Missing x-obsy-action: … header'"]
    B -->|yes| C{"OBSY_OWNER_LOGIN set?"}
    C -->|no| OK["pass"]
    C -->|yes| D{"Tailscale-User-Login = owner?<br/>(case-insensitive)"}
    D -->|yes| OK
    D -->|no| E3["403 'Only the owner's Tailscale login can change Obsy'"]
```

Action values:

| Action | Endpoints |
| --- | --- |
| `services-write` | All `POST`/`PUT`/`DELETE` under `/api/services` (except `validate`) |
| `restart` | `POST /api/apps/:id/restart` |
| `alerts-config` | `PUT /api/alerts/config` |
| `alerts-rule` | `POST /api/alerts/rules`, `DELETE /api/alerts/rules/:id` |
| `alerts-override` | `POST /api/alerts/rules/:id/override` |
| `alerts-mute` | `POST` and `DELETE /api/alerts/mutes` |
| `alerts-test` | `POST /api/alerts/test` |
| `alerts-ack` | `POST /api/alerts/events/:id/ack` |
| `settings-telegram` | `PUT /api/settings/telegram` |

Why a custom header: a browser cannot add a custom header to a cross-origin request without a CORS preflight. Obsy does not answer preflights with permission. So another web site cannot trigger a change with a form or a simple `fetch`.

## 3. Status and metrics

### `GET /api/status` — read

The data of the Overview page. Built by `buildStatus()` in `lib/status/build.ts`.

```jsonc
{
  "generatedAt": "2026-12-02T10:00:00.000Z",
  "hostname": "production-vps",
  "dockerAvailable": true,
  "overall": "operational",           // operational | degraded | down | unknown
  "counts": { "services": 2, "up": 2, "degraded": 0, "down": 0, "unknown": 0 },
  "host": { "cpuPercent": 12.4, "memoryPercent": 61.0, "...": "...",
            "history": { "from": 0, "to": 0, "points": [{ "ts": 0, "cpu": 10, "memory": 60, "disk": 40, "network": 1200 }] } },
  "services": [{
    "id": "expense-tracker", "name": "Expense Tracker", "accent": "violet", "status": "up",
    "containers": [{ "id": "expense-tracker", "container": "expense-tracker-web", "role": "web", "status": "up",
                     "cpu": 0.5, "memory": 80000000, "memoryLimit": 268435456, "restarts": 0, "uptime": 86400 }],
    "checks": [{ "id": "home", "ok": true, "status": "up", "ts": 0, "latencyMs": 42, "statusCode": 200, "error": null }],
    "uptime": { "h24": 100, "d7": 99.9, "d30": 99.8 }, "uptimeSource": "checks",
    "uptimeBars": [{ "day": "2026-09-04", "percent": 100, "total": 1440, "ok": 1440 }],
    "responseTime24h": [{ "ts": 0, "avgLatencyMs": 41 }],
    "logMetrics": { "reqPerMin": 3.2, "errorRate": 0, "p95": 120, "heartbeatAgeS": 12, "heartbeatStale": false, "at": 0 }
  }],
  "incidents": [{ "id": "…", "ruleId": "service-down", "target": "…", "severity": "critical", "state": "resolved",
                  "message": "…", "source": "engine", "startedAt": 0, "resolvedAt": 0 }],
  "collector": { "...": "last snapshot time, job errors" }
}
```

### `GET /api/metrics` — read

The current in-memory snapshot (`DashboardMetrics`): `generatedAt`, `hostname`, `dockerAvailable`, `restartEnabled`, `system`, `apps[]`, `processes[]`.
Side effect: it marks the UI as active, so that the collector reads processes for the next 60 s. If the collector has not started, this route starts it.

### `GET /api/history` — read

| Parameter | Values |
| --- | --- |
| `scope` | `host`, `container`, `service`, `check` |
| `id` | Not for `host`. An app id for `container`; a service id for `service`; `serviceId:checkId` for `check` |
| `range` | `1h`, `24h`, `7d`, `30d` (default `24h`) |
| `from`, `to` | Epoch ms, instead of `range`. At most 90 days. |
| `points` | Number of points (default 120, at most 500) |

Answer: `{ scope, id, from, to, series }`. The content of `series` depends on the scope:

| Scope | `series` |
| --- | --- |
| `host` | `{ host: [points] }` with `cpu`, `memUsed`, `memTotal`, `diskUsed`, `diskTotal`, `netRx`, `netTx`, `load1` (+ `Min`/`Max`) |
| `container` | `{ container, samples: [points] }` with `cpu`, `mem`, `memLimit`, `running`, `restarts` |
| `service` | `{ logMetrics: [points], containers: [{ id, container, role, samples }] }` |
| `check` | `{ checks: [{ ts, count, okCount, avgLatencyMs, maxLatencyMs }] }` |

Errors: `400` (bad parameters), `404` (unknown id), `503` (database not available).

## 4. Logs

| Endpoint | Guard | Content |
| --- | --- | --- |
| `GET /api/logs` | read | Log lines, newest first. See [Logs, section 3](07-logs.md#3-reads-get-apilogs) for parameters. `{ lines, truncated, scanned, errors? }` |
| `GET /api/logs/stream` | read | Server-Sent Events of one container. Parameters `container`, `level`, `q`, `requestId`, `event`. See [Logs, section 4](07-logs.md#4-live-tail-get-apilogsstream). |
| `GET /api/logs/metrics` | read | Log metrics of all apps, or of one with `?container=<app id>`. Per app: `{ id, ok, partial, requests, heartbeat }` or `{ id, ok: false, error }`. |

Status codes: `400` bad parameter (also an unknown app id: "container must be the id of a configured app"), `404` Docker answered "No such container", `405` every method other than `GET` (also `HEAD`), `429` too many reads (`Retry-After: 2`) or tails (`Retry-After: 10`), `503` Docker not available.

## 5. Alerts

### `GET /api/alerts` — read

Query: `service`, `state` (`firing` | `resolved`), `test` (`include` (default) | `exclude` | `only`; any other value gives `400`). `test` filters the `events` list only.

```jsonc
{
  "now": 0,
  "active": [ /* ActiveAlert: firing first, then newest. Each has eventId, ackedAt, ackedBy */ ],
  "rules": [ /* RuleView: each rule with its instances, state, latest value, effective settings */ ],
  "catalogue": [ /* METRICS: the metrics a custom rule can use */ ],
  "defaultRuleIds": ["service-down", "..."],
  "services": [{ "id": "…", "name": "…" }],
  "config": { /* alerts.json, webhook URL cut to its origin */ },
  "configStatus": { "path": "…", "loadedAt": "…", "lastError": null },
  "events": [ /* last 50 events, with ruleName and targetLabel */ ],
  "eventsError": null
}
```

### `GET /api/alerts/events` — read

Query: `limit` (1–200, default 50), `state` (`firing` | `resolved`), `service`, `source` (`engine` or `ai` in practice; any short token of letters, digits, `-` and `_` is accepted), `test` (`include` (default) | `exclude` | `only`).
Answer: `{ "events": [{ id, ruleId, target, severity, state, value, threshold, message, source, startedAt, resolvedAt, ackedAt, ackedBy, ackSource, test }] }`.

| Field | Meaning |
| --- | --- |
| `ackedAt` | Epoch ms of the acknowledgement, or `null` |
| `ackedBy` | For Telegram: `@username`, else first name, else numeric user id, else `someone`. For the web: the Tailscale login (`web` when there is none). `null` when not acked. |
| `ackSource` | `telegram` or `web`, or `null` |
| `test` | `true` for a test alert (its `id` starts with `test-`) |

Test alerts are kept for the same 365 days as other events. The AI rate limit (`POST /api/alerts/events`) never counts them.

### `POST /api/alerts/events/:id/ack` — write (`alerts-ack`)

Acknowledges an alert event from the web UI (the **Acknowledge** button). The body is empty.
The same ack is possible from Telegram. Both are stored in `alert_events` (`acked_at`, `acked_by`, `ack_source`). See [alert engine, section 5.5](06-alert-engine.md#55-acknowledgements).

- The first ack wins. A second ack answers `200` with `changed: false` and the first `ackedBy` and `ackedAt`.
- `acked_by` is the Tailscale login of the request (`web` when there is none).
- Telegram messages that show the event are edited after a changed ack.

| Answer | When |
| --- | --- |
| `200 { event, changed }` | Acked, or already acked (`changed: false`). `event` has the fields of the events list. |
| `403` | Bearer token, or the owner check failed |
| `400` | Missing `x-obsy-action: alerts-ack` header |
| `404 { error: "Alert event not found" }` | Unknown id |
| `503 { error: "History is unavailable" }` | `obsy.db` not available |

### `POST /api/alerts/events` — AI token only

Raise or resolve an AI event. See [alert engine, section 9](06-alert-engine.md#9-ai-events-ai-eventsts) and [AI monitoring hooks](../ai-monitoring.md#ai-events).

| Answer | When |
| --- | --- |
| `201 { id, state: "firing", target }` | New event |
| `200 { …, deduplicated: true }` | Same `dedupeKey` already firing |
| `200 { id, state: "resolved", target }` | Resolved |
| `400` | Body is not a JSON object |
| `401` | No valid AI token |
| `404` | Nothing to resolve |
| `409` | Several services have an open event with this key |
| `413` | Body larger than 16 KiB |
| `422 { errors }` | Invalid fields or unknown `serviceId` |
| `429 + Retry-After` | More than 10 new AI events in the last hour |

### Alert writes

| Endpoint | Body | Effect |
| --- | --- | --- |
| `PUT /api/alerts/config` | The whole `alerts.json` | Validates and replaces the file. |
| `POST /api/alerts/rules` | `{ id?, name, service?, metric, above \| below, for?, severity }` | Creates a custom rule (id from the name when absent; answer `201`) or replaces the rule with this id (answer `200`). |
| `DELETE /api/alerts/rules/:ruleId` | — | Deletes a custom rule. A default rule gives `400`. |
| `POST /api/alerts/rules/:ruleId/override` | `{ service?, enabled?, threshold?, for?, severity? }` (`null` removes a field) | Adds, changes or removes an override of a rule, rule-wide or for one service. |
| `POST /api/alerts/mutes` | `{ rule?, service?, duration: "1h" \| "8h" \| "24h" \| "resolved" }` | Adds a mute. |
| `DELETE /api/alerts/mutes` | `{ rule?, service? }` | Removes the mutes with this scope. |
| `POST /api/alerts/test` | `{ kind?, ruleId?, target?, severity?, source?: "ai", eventId? }`, all optional; an empty body is a generic firing test | Sends a test alert to each notifier and records it as a test event (`test-…` id). `kind` is `firing` (default) or `resolved` (then `eventId` is required). See [alert engine, section 10](06-alert-engine.md#10-test-alerts). |
| `PUT /api/settings/telegram` | `{ enabled?, notifyResolved?, quietHours?, repeat? }` | Changes `channels.telegram` only. |

`POST /api/alerts/test` answers:

| Answer | When |
| --- | --- |
| `200 { results, eventId, kind, stored, telegram }` | Sent. `results` has one entry per notifier. `stored: false` means no history row (obsy.db unavailable). `telegram` is the Telegram status: a notifier that is not configured or switched off is skipped silently, so check `results` and `telegram` before you read `ok` as sent. |
| `400` | Body is not a JSON object, an unknown field, a bad value (for example `kind` or `severity`), unknown `ruleId` or `target`, `eventId` that is not a test event, or one that is already resolved |
| `404` | `resolved` with an unknown `eventId` |
| `413` | Body larger than 16 KiB |
| `503` | The first rule check has not run yet (within 15 s of start; a rule-based test, or an AI-style test with a service id as `target`), or obsy.db is unavailable (a `resolved` test) |

Unknown body keys give `400`. Validation errors give `422 { error, errors }` (except `POST /api/alerts/test`, which answers `400` for bad values).
An unknown rule or service gives `404`. While `alerts.json` on disk is invalid, edits give `409` (`PUT /api/alerts/config` still works, so that you can fix the file).

## 6. Services

| Endpoint | Guard | Body | Answer |
| --- | --- | --- | --- |
| `GET /api/services` | browser only | — | `{ config, version, status }` (the config, its version, the file status) |
| `POST /api/services` | write | `{ service, baseVersion? }` | `{ service, version }` |
| `PUT /api/services/:id` | write | `{ patch, newId?, baseVersion? }` | `{ service, version }`. After a rename, also `alertsUpdated` (count), or `warning` when `alerts.json` could not be updated. |
| `DELETE /api/services/:id` | write | — | `{ removed, version }` |
| `POST /api/services/reorder` | write | `{ ids: [...] }` | `{ config, version }` |
| `POST /api/services/:id/checks` | write | `{ check, baseVersion? }` | `{ service, check, version }` |
| `PUT /api/services/:id/checks/:checkId` | write | `{ patch, baseVersion? }` (changing `type` replaces the check) | `{ service, check, version }` |
| `DELETE /api/services/:id/checks/:checkId` | write | — | `{ service, version }` |
| `POST /api/services/validate` | browser only | `{ service, replaceId? }`. With `replaceId`, the existing service is replaced by the test service (fields not given are removed). Bad JSON gives `400`. | `{ valid, errors: [...] }`; nothing is saved |
| `GET /api/services/discover` | browser only | — (`?refresh=1` skips the 10 s cache) | `{ candidates, error? }` |

Send the version as `If-Match: <version>` (or `baseVersion`). `If-Match: *` is ignored. `DELETE` routes do not read a body.
 See [service management](08-service-management.md#12-error-mapping) for the error codes (`404`, `409`, `422`).

## 7. Containers

### `POST /api/apps/:id/restart` — write (`restart`)

Restarts the container of the app id `:id`.

| Answer | When |
| --- | --- |
| `200 { restarted: ‹app id›, container, at: ‹ISO time› }` (with `Cache-Control: no-store`) | Restarted |
| `403` | `OBSY_DISABLE_RESTART=true`, or write guard refused |
| `404` | Unknown app id |
| `500` | Docker error (its message) |
| `503` | Docker not available |

## 8. Settings

### `GET /api/settings` — browser only

```jsonc
{
  "telegram": { "configured": true, "enabled": true, "chatIdMasked": "…4321", "lastSentAt": "…", "lastError": null,
                "heldCount": 0, "verify": { "ok": true, "username": "my_bot" },
                "quietHours": null, "repeat": "6h", "notifyResolved": true },
  "access": { "ownerRestricted": true },
  "integrations": { "tokens": { "OBSY_API_TOKEN": true, "OBSY_AI_TOKEN": true, "OBSY_WEBHOOK_SECRET": true },
                    "webhook": { "origin": "http://host.docker.internal:8787", "events": ["firing","resolved"], "...": "..." },
                    "secretsEnvLines": ["OBSY_API_TOKEN=…", "..."] },
  "config": { "dir": "/config", "services": { "path": "…", "loadedAt": "…" }, "alerts": { "...": "..." } },
  "storage": { "path": "/config/obsy.db", "sizeBytes": 1234567, "rows": { "host_samples": 10080 },
               "retention": { "rawDays": 7, "hourlyDays": 90 } },
  "collector": { "started": true, "lastSnapshotAt": "…", "jobs": [{ "name": "snapshot", "runs": 100, "failures": 0 }] },
  "process": { "rssBytes": 90000000, "uptimeSeconds": 3600, "version": "0.1.0", "node": "v22.x" }
}
```

The Telegram `getMe` call (`verify`) runs at most once per 10 minutes. No secret value is in the answer.

## 9. Quick examples with a token

```bash
BASE=http://127.0.0.1:3001
AUTH="Authorization: Bearer $OBSY_API_TOKEN"
curl -s -H "$AUTH" $BASE/api/status
curl -s -H "$AUTH" "$BASE/api/history?scope=service&id=expense-tracker&range=1h"
curl -s -H "$AUTH" "$BASE/api/alerts/events?state=firing&limit=20"
curl -s -H "$AUTH" "$BASE/api/logs?container=expense-tracker&since=15m&level=warn"
```

More examples are in [AI monitoring hooks](../ai-monitoring.md#read-api).
