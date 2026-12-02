# Configuration

This document describes the config directory, the two JSON files, the secrets, and the code that reads and writes them.

Source files: `lib/config/*`, `lib/alerts/config.ts`, `lib/alerts/edit.ts`.

## 1. The config directory

```text
~/.config/obsy/              # on the host (OBSY_CONFIG_DIR_HOST)
│                            # mounted read-write at /config in the container (OBSY_CONFIG_DIR=/config)
├── services.json            # what to monitor         (UI + hand edits)
├── alerts.json              # alert rules and channels (UI + hand edits)
├── secrets.env              # tokens (chmod 600, passed as environment variables by Compose)
├── obsy.db                  # SQLite (+ obsy.db-wal, obsy.db-shm)
└── backups/
    ├── services.2026-11-27T10-00-00.000Z.json   # last 10 per file
    ├── alerts.2026-11-27T10-05-00.000Z.json
    └── migration-<timestamp>.json               # report of the v1 migration
```

`configDir()` (`lib/config/dir.ts`) returns `OBSY_CONFIG_DIR`, else `~/.config/obsy`. It makes the folder when it is missing.

The container runs as the host user (`OBSY_UID:OBSY_GID`, default `1000:1000`). So all files in the folder belong to the user, and no sudo is necessary.

## 2. The `ConfigFile` store

Both JSON files use one generic store: `createConfigFile<T>()` in `lib/config/file-store.ts`.
`sharedConfigFile()` keeps one instance per path on `globalThis`.

```mermaid
flowchart TB
    subgraph ConfigFile["ConfigFile‹T›"]
        get["get()"]
        save["save(next)"]
        status["status()"]
        cache["cache: value (deep-frozen),<br/>fingerprint, loadedAt, lastError"]
    end
    W["fs.watch(dir)<br/>debounce 150 ms"] -->|"dirty = true"| refresh
    get --> refresh["refresh(): one load at a time"]
    refresh --> stat{"stat() fingerprint<br/>ino:size:mtime:ctime<br/>changed?"}
    stat -->|no| cache
    stat -->|yes| read["readFile"] --> parse{"parseJson<br/>(line, column on error)"}
    parse -->|error| err["lastError = 'file line L, column C: …'<br/>keep last valid value"]
    parse -->|ok| val{"validate()"}
    val -->|errors| err
    val -->|ok| cache
    save --> v2{"validate()"}
    v2 -->|errors| throw["throw ConfigValidationError"]
    v2 -->|ok| chain["serialized after earlier saves"]
    chain --> bk["backup current file → backups/<br/>prune to last 10"]
    bk --> aw["writeFileAtomic: temp file, fsync,<br/>chmod 0644, rename"]
    aw --> cache
```

Behavior:

| Behavior | Detail |
| --- | --- |
| **Cached reads** | `get()` returns the cached value. It calls `stat()` first. It reads the file again only when the fingerprint changed. |
| **Watching** | `fs.watch` on the directory marks the file dirty (debounce 150 ms). If `fs.watch` does not work (some bind mounts), the `stat()` check on each `get()` still detects changes. |
| **Last valid value** | An invalid file never replaces the value. `status().lastError` holds the message. The message has a line and column for syntax errors, and a JSON path for validation errors. |
| **Default value** | While the file does not exist, `get()` returns the default value (empty services, or the default alerts config). |
| **Removed file** | If the file was loaded before and then removed, Obsy keeps the last value and reports "was removed". |
| **Frozen values** | The returned value is deep-frozen. Callers must clone it before they change it. |
| **Serialized saves** | Saves run one after the other. A load that started before a save cannot overwrite the saved value (`generation` counter). |
| **Atomic writes** | Write to a temporary file in the same directory, `fsync`, `chmod 0644`, `rename`. A crash never leaves a half-written file. |
| **Backups** | Before each save, the current file is copied to `backups/<name>.<ISO time>.json`. Only the last 10 per file stay. |

## 3. `services.json`

### 3.1 Format

```json
{
  "version": 2,
  "services": [
    {
      "id": "expense-tracker",
      "name": "Expense Tracker",
      "accent": "violet",
      "containers": [
        { "name": "expense-tracker-web", "role": "web" },
        { "name": "expense-tracker-worker", "role": "worker" }
      ],
      "checks": [
        {
          "id": "home",
          "type": "http",
          "url": "http://host.docker.internal:3000/",
          "interval": "60s",
          "timeout": "5s",
          "expect": { "status": [200, 299], "maxResponseMs": 2000, "bodyContains": null }
        }
      ],
      "logs": { "requestMetrics": true },
      "alerts": { "mute": false }
    },
    {
      "id": "postgres",
      "name": "Database",
      "checks": [{ "id": "port", "type": "tcp", "host": "host.docker.internal", "port": 5432, "interval": "60s" }]
    }
  ]
}
```

### 3.2 Data model

```mermaid
classDiagram
    class ServicesConfig {
        version: 2
        services: Service[]
    }
    class Service {
        id: string  «a-z0-9-, 1–63»
        name: string «1–100»
        accent?: string
        port?: number
        containers?: ServiceContainer[]
        checks?: Check[]
        logs?: requestMetrics?: boolean
        alerts?: mute?: boolean
    }
    class ServiceContainer {
        name: string «Docker name»
        role: web | worker | other
    }
    class Check {
        id: string
        interval?: "60s"
        timeout?: "5s"
    }
    class HttpCheck {
        type: "http"
        url: http(s) URL
        method?: GET | HEAD
        expect?: status, maxResponseMs, bodyContains
    }
    class TcpCheck {
        type: "tcp"
        host: string
        port: 1–65535
    }
    ServicesConfig "1" --> "*" Service
    Service "1" --> "*" ServiceContainer
    Service "1" --> "*" Check
    Check <|-- HttpCheck
    Check <|-- TcpCheck
```

### 3.3 Validation rules

`validateServicesConfig()` in `lib/config/validate.ts` is hand-written (no schema library).
Each error message has a JSON path, for example `services[0].checks[1].url: must be an http(s) URL`.

| Field | Rule |
| --- | --- |
| root | Object with `version` and `services` only. `version` must be `2`. |
| `service.id` | `^[a-z0-9][a-z0-9-]{0,62}$`. Unique across services. |
| `service.name` | Non-empty, at most 100 characters. |
| `service.accent` | `^[a-z][a-z0-9-]{0,31}$` (a color name). |
| `service.port` | Integer 1–65535. |
| service content | At least one container or one check. |
| `container.name` | Docker rule `^[a-zA-Z0-9][a-zA-Z0-9_.-]+$`. Unique across **all** services. |
| `container.role` | `web`, `worker` or `other`. |
| `check.id` | Same pattern as service id. Unique within its service. |
| `check.type` | `http` or `tcp`. |
| `check.interval` | Duration (`ms`, `s`, `m`, `h`), at least `10s`. Default `60s`. |
| `check.timeout` | Duration. Shorter than the interval. Default `5s`. |
| `http.url` | `http:` or `https:` with a host. At most 2048 characters. |
| `http.method` | `GET` or `HEAD`. |
| `http.expect.status` | Two integers 100–599, first ≤ second. Default `[200, 399]` at run time. |
| `http.expect.maxResponseMs` | Positive integer. |
| `http.expect.bodyContains` | Non-empty string (≤ 2048) or `null`. |
| `tcp.host` | Host name or IP, 1–253 characters. |
| `tcp.port` | Integer 1–65535. |
| unknown keys | Refused at every level, with the list of allowed keys. |

### 3.4 App ids

Many parts of Obsy (dashboard, Logs API, restart, alert labels) use one id per monitored container.
`mapServicesToApps()` in `lib/collector/apps.ts` is the only place that makes these ids.

| Container | App id | App name |
| --- | --- | --- |
| Main container (first `web`, else first) | `<serviceId>` | `<service name>` |
| Another container whose role is unique in the service (not `other`) | `<serviceId>-<role>` | `<service name> <role>` |
| Another container whose role is `web` or `worker` but not unique | `<serviceId>-<container name>` | `<service name> <role>` |
| A container with the role `other` | `<serviceId>-<container name>` | `<service name> (<container name>)` |

Ids are cut to 64 characters. Clashes get `-2`, `-3`, and so on.
Example: `expense-tracker-web` → `expense-tracker`; `expense-tracker-worker` → `expense-tracker-worker`.

The main container also carries the service's first HTTP check (`healthCheck`). A running main container is "degraded" when this check failed or when its Docker healthcheck is "unhealthy". Otherwise it is "live".

## 4. v1 migration

v1 used a flat `apps.json` list: `[{ id, name, container, port?, healthUrl?, accent? }]`.

`ensureServicesConfig()` runs one time per process and directory (a failed attempt is forgotten after 60 seconds).

```mermaid
flowchart TB
    A{"services.json exists?"} -->|yes| Z["nothing to do"]
    A -->|no| B{"v1 source?<br/>1. OBSY_APPS_CONFIG (JSON text)<br/>2. OBSY_APPS_CONFIG_PATH<br/>   (default /etc/obsy/apps.json)"}
    B -->|none| E["write empty services.json"]
    B -->|found| C["ask Docker: does each container exist?<br/>inspect Obsy's own networks"]
    C --> D["migrateV1()"]
    D --> D1["slugify ids, make them unique"]
    D --> D2["drop entries whose container does not exist"]
    D --> D3["merge '*-worker' entries into their parent<br/>service as role: worker"]
    D --> D4["healthUrl → http check 'health'<br/>rewritten to an address Obsy can reach"]
    D1 & D2 & D3 & D4 --> F["validate, write services.json"]
    F --> G["write backups/migration-‹time›.json<br/>(migrated, merged, dropped, warnings)"]
```

Other migration details:

- `migrateV1()` also drops an entry when its container name is invalid or appears two times.
- An entry with "worker" in its id or container name merges into a parent as a worker. The parent has the id `<id without -worker>`. Or, when the container name is `‹prefix›-worker`, the parent container is `‹prefix›` or starts with `‹prefix›-`.
- A worker-like entry with no parent stays as its own service, with `role: worker`.
- If validation fails, Obsy still writes the file and reports the errors. The file store then keeps the last valid version (none, the first time).

The health-URL rewrite matters because a port that the host publishes on `127.0.0.1` is not reachable from inside a container through `host.docker.internal`.
`reachableHealthUrl()` uses `lib/docker-network.ts` to pick a shared Docker network, the host gateway, or loopback. If nothing can reach the port, it drops the URL and adds a warning; Obsy then uses Docker state and the Docker healthcheck.

## 5. `alerts.json`

### 5.1 Format

```json
{
  "version": 2,
  "defaults": true,
  "channels": {
    "telegram": {
      "enabled": true,
      "notifyResolved": true,
      "quietHours": { "from": "23:00", "to": "07:00" },
      "repeat": "6h"
    },
    "webhook": {
      "enabled": true,
      "url": "http://host.docker.internal:8787/obsy",
      "events": ["firing", "resolved"],
      "timeoutMs": 10000
    }
  },
  "overrides": [
    { "rule": "host-memory", "threshold": 85 },
    { "rule": "slow-response", "service": "expense-tracker", "threshold": 1500, "for": "10m" },
    { "rule": "error-rate", "service": "llm-wiki", "enabled": false }
  ],
  "rules": [
    { "id": "expense-p95", "name": "Expense Tracker p95 slow", "service": "expense-tracker",
      "metric": "service.p95_ms", "above": 800, "for": "10m", "severity": "warning" }
  ],
  "mutes": [
    { "service": "expense-tracker", "until": "2026-12-02T18:00:00.000Z" },
    { "rule": "host-cpu", "until": null, "createdAt": "2026-12-02T09:00:00.000Z" }
  ]
}
```

### 5.2 Fields

| Field | Meaning | Default |
| --- | --- | --- |
| `defaults` | `false` turns off all 12 default rules. | `true` |
| `channels.telegram.enabled` | Send to Telegram. Required when the `telegram` object is present. | `true` (when `telegram` is absent) |
| `channels.telegram.notifyResolved` | Send "resolved" messages. | `true` |
| `channels.telegram.quietHours` | `{ from: "HH:MM", to: "HH:MM" }` or `null`. | `null` |
| `channels.telegram.repeat` | Reminder interval for critical alerts, at least `5m`. `null` turns reminders off. | `"6h"` |
| `channels.webhook.enabled` | Send to the webhook. Required when the `webhook` object is present. | — |
| `channels.webhook.url` | `http` or `https` URL. | — |
| `channels.webhook.events` | Non-empty subset of `firing`, `resolved`, `reminder`. | `["firing","resolved"]` |
| `channels.webhook.timeoutMs` | 1000–60000. | `10000` |
| `overrides[]` | `{ rule, service?, enabled?, threshold?, for?, severity? }`. Without `service`, it applies to all targets. | `[]` |
| `rules[]` | Custom rules: `{ id, name, service?, metric, above \| below, for?, severity }`. | `[]` |
| `mutes[]` | `{ rule?, service?, until, createdAt? }`. `until: null` with `createdAt` means "until resolved". | `[]` |

`resolveAlertsConfig()` fills in the defaults of the Telegram channel. The engine uses the resolved form.
The webhook notifier applies the defaults of `events` and `timeoutMs` itself (`lib/alerts/notify/webhook.ts`).

Validation limits:

- Each array (`overrides`, `rules`, `mutes`) has at most 500 entries.
- A rule name has at most 100 characters.
- A custom rule id cannot be the id of a default rule.
- A custom rule with a host metric cannot have `service`.
- A custom rule has exactly one of `above` and `below`.

### 5.3 Edits from the UI

`lib/alerts/edit.ts` has pure edit functions: `applyOverride`, `upsertCustomRule`, `deleteCustomRule`, `addMute`, `removeMute`, `pruneMutes`, `applyTelegram`, `renameServiceReferences`.
`editAlertsConfig()` runs one edit at a time. It reads the latest config, removes expired mutes (`pruneMutes`), applies the edit, validates, and saves.
It refuses the edit with 409 while `alerts.json` on disk is invalid.
`replaceAlertsConfig()` saves a full new config (the raw config endpoint). It uses the same queue, and it works also while the file on disk is invalid: this is how a broken file gets fixed.
When a service id changes, `renameServiceReferences()` updates overrides, rules and mutes that name the old id.

## 6. Secrets and environment variables

`secrets.env` holds `KEY=value` lines. Compose loads it with `env_file` (the file is optional).
Obsy reads all secrets from `process.env`. It never reads `secrets.env` directly.

The full list of environment variables is in [deployment and operations](11-deployment-and-operations.md#4-environment-variables).
