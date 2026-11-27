# Obsy v2 — status page, service management and alerting

Goal: make Obsy the single, lightweight monitoring tool for the VPS — Beszel-style host/container
history, Gatus-style uptime checks, and Telegram alerts — reachable only over Tailscale, configurable
from the UI, with no sudo needed after the first install. Budget: Obsy stays under ~100 MB RAM
(enforced by a 192 MB container limit) and adds **no new npm dependencies**.

---

## 1. What changes, at a glance

| Today | v2 |
|---|---|
| `/etc/obsy/apps.json` (root-owned, needs sudo, read-only mount) | `~/.config/obsy/` owned by you, editable from the UI and by hand |
| A flat list of containers ("apps") | **Services**: a service groups its containers and its checks (HTTP / TCP) |
| Every open browser tab triggers `docker inspect/stats` every 5 s | One **background collector** gathers data on a schedule; the API serves the cached snapshot |
| History = last 18 samples held in the browser | **SQLite history** (built into Node 22): 1-min samples for 7 days, hourly for 90 days |
| No alerts | **Alert engine** with ready-made defaults and Telegram notifications (fired + resolved) |
| Tabs held in client state on one page | Real routes: `/`, `/services/[id]`, `/host`, `/logs`, `/alerts`, `/settings` |

---

## 2. Configuration: `~/.config/obsy/`

Mounted read-write into the container at `/config`. The container runs as your user
(`user: "1000:1000"`, plus the docker group), so files stay owned by you — no sudo, ever.

```
~/.config/obsy/
├── services.json    # what to monitor        (UI + hand-editable)
├── alerts.json      # alert rules & channels (UI + hand-editable)
├── secrets.env      # TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID — chmod 600, never shown in the UI
├── obsy.db          # SQLite: history, check results, alert events (managed by Obsy)
└── backups/         # last 10 versions of each JSON file, written before every UI save
```

**Rules**
- The JSON files are the source of truth. The UI reads and writes them, so hand edits and UI edits both work.
- Writes are atomic (write a temp file, then rename) and validated before saving. An invalid hand edit is
  reported in the UI ("services.json line 12: …") while Obsy keeps running with the last valid config.
- Obsy watches the files and reloads them on change. No restart is needed.
- **One-time migration:** on first start, if `services.json` is missing and `/etc/obsy/apps.json` or `OBSY_APPS_CONFIG`
  exists, Obsy converts it and writes `services.json`. After that the old file can be deleted.

### `services.json` (new format)

```json
{
  "version": 2,
  "services": [
    {
      "id": "expense-tracker",
      "name": "Expense Tracker",
      "accent": "violet",
      "containers": [
        { "name": "expense-tracker-web",    "role": "web" },
        { "name": "expense-tracker-worker", "role": "worker" }
      ],
      "checks": [
        { "id": "home", "type": "http", "url": "http://host.docker.internal:3000/",
          "interval": "60s", "timeout": "5s",
          "expect": { "status": [200, 299], "maxResponseMs": 2000, "bodyContains": null } }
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

- A service may have containers only, checks only (for example an external URL), or both.
- `role: "worker"` turns on the heartbeat (`tick`) tracking that today depends on the container name.
- Check types in v2: `http` (status code, latency, body contains, TLS certificate expiry for https) and `tcp` (port open).
  `docker` health comes from the containers automatically.
- Host monitoring (CPU, RAM, disk, network, load, processes) is always on and needs no config.

---

## 3. Background collector (server side)

Started once from Next.js `instrumentation.ts` (`register()`), guarded so it runs only in the Node runtime
and only once per process.

| Job | Interval | Source |
|---|---|---|
| Host snapshot (CPU, RAM, disk, net, load) | 15 s | `/host/proc`, `statfs` (existing code) |
| Containers (state, restarts, CPU, memory vs limit) | 15 s | one `docker inspect` + one `docker stats` for all |
| Processes (top CPU/RAM) | 15 s, only while someone has the page open | existing code |
| HTTP / TCP checks | per check (default 60 s) | `fetch` / `net.connect` |
| Log metrics (req/min, error rate, p95, heartbeat) | 60 s | existing `lib/logs/metrics` (already cached) |
| Write samples to SQLite | 60 s (averaged from the 15 s samples) | — |
| Retention: roll up to hourly, prune | hourly | — |

- `/api/metrics` returns the latest in-memory snapshot instead of running Docker per request.
  Opening five tabs no longer costs five times the work.
- The existing restart action and Logs API stay as they are. They read container names from `services.json`.

### Storage: `obsy.db` (built-in `node:sqlite`, zero dependencies)

```
host_samples(ts, cpu, mem_used, mem_total, disk_used, disk_total, net_rx, net_tx, load1)
container_samples(ts, container, cpu, mem, mem_limit, running, restarts)
check_results(ts, service_id, check_id, ok, latency_ms, status_code, error)
service_metrics(ts, service_id, req_per_min, error_rate, p95_ms, heartbeat_age_s)
alert_events(id, rule_id, target, severity, state, value, started_at, resolved_at, source, message)
alert_state(rule_id, target, state, since, last_notified_at)   -- survives restarts, no duplicate messages
```

- Retention: 1-minute rows for 7 days, then hourly averages, minimums and maximums for 90 days. Alert events are kept for 1 year.
- Estimated size: under 20 MB. RAM cost is a few MB, because charts read from disk on request.
- Uptime % for a service = successful checks / all checks in the window. Container "running" counts when there's no check.

---

## 4. Pages (UI refactor)

The current single-page tabs become real routes, so links, the browser back button and bookmarks work.

**Overview `/` — becomes the status page (Gatus + Beszel in one screen)**
1. A banner: "All systems operational", or "2 active alerts" with links.
2. **Active alerts** strip (only shown when something is firing).
3. **Services grid**: one row per service, showing:
   - status dot
   - uptime % for 24 h, 7 d and 30 d
   - **90-bar uptime strip** (one bar per day; hover for incidents)
   - response time sparkline (24 h)
   - CPU and memory now
4. **Host cards**: CPU, RAM, disk and network with **real 24 h sparklines** from the database, replacing the 18 browser samples.
5. **Recent incidents**: the last 10 alert events with duration ("expense-tracker down · 4 min · resolved 14:32").

**Service detail `/services/[id]`** (replaces the Applications side panel)
- Charts with a 1 h / 24 h / 7 d / 30 d range: response time, uptime, CPU, memory vs limit, req/min, error rate, p95.
- Containers list: image, uptime, restarts, health, and the **Restart** button.
- Checks list: last result, last error, TLS expiry.
- The service's alert rules, with toggles, and its incident history.
- A link to the logs, already filtered to this service.

**Host `/host`**: the Beszel-style host view. CPU, RAM, disk, network and load charts with a range picker,
plus the **Processes** table, which moves here.

**Services `/services`**: list, plus **Add service**:
- **Discovery:** shows running containers that aren't monitored yet (from `docker ps`). Click one, and the name, port and
  Docker healthcheck are filled in. Add an HTTP check with one field (URL). Save → written to `services.json`.
- Edit / remove / reorder. Validation is shown inline.

**Alerts `/alerts`** and **Settings `/settings`**: see section 5.

**Charts:** hand-written SVG components (line/area with hover tooltip, uptime bars), extending the existing
`Sparkline`. No chart library, so the bundle stays small.

---

## 5. Alerting — designed to be easy

### Zero-config defaults
Once Telegram is set up, these rules are **on automatically** for the host and **every service**, with nothing to write:

| Rule | Condition | Severity |
|---|---|---|
| Service down | any check failing, or container not running, for 2 checks in a row | critical |
| Slow responses | response time > 2000 ms for 5 min | warning |
| Restart loop | ≥ 3 container restarts in 10 min | critical |
| Container memory near limit | > 90 % of its limit for 5 min | warning |
| Worker heartbeat lost | no `tick` for 90 s (worker containers) | critical |
| Error rate | > 5 % of requests are 5xx for 5 min (at least 20 requests) | warning |
| TLS certificate expiring | < 14 days | warning |
| Host RAM | > 90 % for 5 min | critical |
| Host disk | > 85 % | warning; > 95 % critical |
| Host CPU | > 90 % for 10 min | warning |
| Docker unreachable | Obsy cannot talk to Docker for 1 min | critical |

You only adjust: a toggle, a number, or the duration, either per rule or per service.

### `alerts.json`

```json
{
  "version": 2,
  "defaults": true,
  "channels": {
    "telegram": { "enabled": true, "notifyResolved": true, "quietHours": null }
  },
  "overrides": [
    { "rule": "host-memory", "threshold": 85 },
    { "rule": "slow-response", "service": "expense-tracker", "threshold": 1500, "for": "10m" },
    { "rule": "error-rate", "service": "llm-wiki", "enabled": false }
  ],
  "rules": [
    { "id": "expense-p95", "name": "Expense Tracker p95 slow", "service": "expense-tracker",
      "metric": "service.p95_ms", "above": 800, "for": "10m", "severity": "warning" }
  ]
}
```

- **Overrides** change a default rule. **Rules** add custom ones from a fixed list of metrics,
  for example `host.memory.percent`, `host.disk.percent`, `container.memory.percent`, `check.latency_ms`,
  `check.ok`, `service.error_rate`, `service.p95_ms`, `service.heartbeat_age_s`.
- The UI writes this file for you. A form has a dropdown for the metric, a number, and a duration. Writing JSON by hand is optional.

### Alert lifecycle

```
OK ──condition true──▶ PENDING ──true for "for"──▶ FIRING ──false 2× in a row──▶ RESOLVED ──▶ OK
                          └──false──▶ OK                 └─ reminder every 6 h (critical only, optional)
```

- 🔴 message on **FIRING**, ✅ message on **RESOLVED** with how long it lasted. You never get one message per sample.
- Missing data doesn't count as a failure. For example, when Docker is down only the "Docker unreachable" alert fires,
  not one alert per container.
- **Grouping:** alerts that fire within 10 s of each other go in one Telegram message.
- **Silence:** mute a rule or a service for 1 h / 8 h / 24 h / until resolved, from the UI or from a button in the Telegram message (later).
- State is stored in `alert_state`, so restarting Obsy neither re-sends nor forgets alerts that are firing.

### Telegram message example

```
🔴 CRITICAL · Expense Tracker is down
Check "home" failed 2× — HTTP 502 (expected 200–299)
Since 14:28 · production-vps
Open: https://obsy.<tailnet>.ts.net/services/expense-tracker

✅ RESOLVED · Expense Tracker is back up (down 4 min)
```

### Alerts page
- Active alerts. All rules, grouped as Host / per service, each with a toggle, threshold, duration and mute button.
- An **"Add rule"** form. **"Send test notification"** button. Incident history with filters.

### Settings page
- Telegram status ("connected as @your_bot → chat 123…") and a test button. The token is read from `secrets.env` and never displayed.
- A config health panel (files OK / last error), retention info, database size, and Obsy's own memory use.

Telegram is sent with a single `fetch` to `api.telegram.org/bot<token>/sendMessage`. It's outbound only, so it works
while the UI stays Tailscale-only.

---

## 6. Ready for AI later (built in now, used later)

- **Webhook channel**: in `alerts.json`, `channels.webhook = { url, events: ["firing","resolved"] }`. Each alert event
  is POSTed as JSON (rule, service, value, threshold, started_at, links to the related API queries). This is what will
  start an AI triage run (Claude Code headless on the VPS), which then replies in Telegram.
- **Read-only API for an AI agent**: `/api/status`, `/api/history?metric=…&range=24h`, `/api/alerts/events`, plus the
  existing `/api/logs` and `/api/logs/metrics`. Access is scoped by a separate read-only token in `secrets.env`.
- **AI-raised alerts**: `POST /api/alerts/events` with `source: "ai"`. Through it an AI daily review can raise a warning
  such as "disk full in ~3 weeks", which goes through the same Telegram and history path as any other alert.
  The AI can never modify config or restart containers through this token.

---

## 7. Deployment & security

- **Tailscale only:** keep binding `127.0.0.1:3001`, then one command, once: `sudo tailscale serve --bg 3001`, which
  gives `https://<vps>.<tailnet>.ts.net`. Optionally restrict the write endpoints (config, restart, mute)
  to your Tailscale login using the `Tailscale-User-Login` header that `tailscale serve` adds.
- All write endpoints keep the custom-header CSRF guard used by restart (`x-obsy-action`).
- Compose changes (`docker-compose.yml` + `vps-apps/deploy/compose/obsy.yml` + `deploy/adapters/obsy.sh`):
  ```yaml
  user: "${OBSY_UID:-1000}:${OBSY_GID:-1000}"
  group_add: ["${DOCKER_GID:-990}"]
  mem_limit: 192m
  env_file: [{ path: "${OBSY_CONFIG_DIR}/secrets.env", required: false }]
  volumes:
    - ${OBSY_CONFIG_DIR:-${HOME}/.config/obsy}:/config
  environment:
    OBSY_CONFIG_DIR: /config
  ```
  The `/etc/obsy/apps.json` mount is removed after migration. `obsy.sh` creates the directory if it's missing
  instead of requiring the file.
- The Docker socket stays mounted, as today. As the existing comment notes, it gives full Docker control, which is
  one more reason to keep Obsy reachable only over Tailscale.

---

## 8. Delivery — 5 pull requests, each usable on its own

| PR | Content | You get |
|---|---|---|
| **1. Foundation** | `~/.config/obsy`, `services.json` v2 + validation + migration + file watching, background collector, cached `/api/metrics`, SQLite history + retention, compose/deploy changes | Same UI, no sudo, much less work per request, history starts recording |
| **2. Status page & routes** | Route refactor, new Overview (status page), `/host` (+ processes), `/services/[id]` charts, SVG chart components | Beszel + Gatus views |
| **3. Service management** | Add/edit/remove services in the UI, Docker discovery, HTTP/TCP checks, TLS expiry | Add apps without touching files |
| **4. Alerting** | Rule engine + defaults, `alerts.json`, Telegram channel, Alerts + Settings pages, mute, incident history | Telegram notifications |
| **5. AI hooks** | Webhook channel, read-only API token, AI-raised events endpoint | Ready for AI triage and daily review |

Each PR includes vitest tests (config validation/migration, rule state machine, rollups, Telegram formatting)
and keeps `npm run typecheck` and `npm test` passing. Before starting, per `AGENTS.md`, check the Next 16 docs
in `node_modules/next/dist/docs/` for `instrumentation.ts` and routing.

---

## 9. Decisions to confirm

1. The Overview becomes the status page (recommended), rather than adding a separate `/status` page.
2. The Telegram token lives in `secrets.env` (recommended), rather than being entered in the UI.
3. Retention of 7 days at 1-minute resolution plus 90 days hourly is enough.
4. Restrict write actions to your Tailscale login: yes or no.
5. Clean up the 4 entries in `/etc/obsy/apps.json` that aren't running during migration (investment, skoda-api, skoda-gateway, codex-telegram-bridge).

---

## 10. Decisions (confirmed 2026-11-27)

All five recommendations in section 9 were accepted: Overview becomes the status page, the token lives in `secrets.env`,
retention is 7 d at 1 min plus 90 d hourly, write actions are restricted to the owner's Tailscale login, and the dead
entries are dropped during migration.

## 11. Task breakdown and model routing

Model choice follows the shape of the work:
- **opus**: design-heavy logic where subtle bugs are costly (state, concurrency, migrations).
- **sonnet**: well-specified features and UI.
- **haiku**: mechanical edits (config files, docs).
- Every PR ends with an **opus review** before it is opened.

| # | Task | Depends on | Model | Main files |
|---|---|---|---|---|
| **PR 1 — Foundation** |||||
| T1 | Config v2: types, validator, loader, atomic writer + backups, file watcher, v1→v2 migration (drop dead containers) | — | opus | `lib/config/*` |
| T2 | Storage: `node:sqlite` db, schema, writes, rollup and retention, history queries | — | sonnet | `lib/store/*` |
| T3 | Collector: split `lib/metrics.ts`, start from `instrumentation.ts`, cached snapshot, `/api/metrics` + logs + restart read services | T1, T2 | opus | `lib/collector/*`, `instrumentation.ts`, `lib/metrics.ts`, `lib/logs/*` |
| T4 | Deploy: Dockerfile/compose (uid 1000, `/config`, 192 MB, `env_file`), README; vps-apps `obsy.yml`/`obsy.sh` as a separate PR | T1 | haiku | `docker-compose.yml`, `Dockerfile`, `README.md`, vps-apps |
| R1 | Review PR 1 | T1–T4 | opus | — |
| **PR 2 — Status page and routes** |||||
| T5 | SVG chart components (line/area + tooltip, uptime bars, range picker) | — | sonnet | `app/components/charts/*` |
| T6 | Read APIs: `/api/status`, `/api/history` | PR 1 | sonnet | `app/api/status`, `app/api/history` |
| T7 | Route refactor: shell nav, Overview = status page, `/host` (+ processes), `/services/[id]` | T5, T6 | sonnet | `app/**` |
| R2 | Review PR 2 | T5–T7 | opus | — |
| **PR 3 — Service management** |||||
| T8 | HTTP/TCP checks + TLS expiry in the collector, `check_results` | PR 1 | sonnet | `lib/collector/checks.ts` |
| T9 | Write APIs: services CRUD, Docker discovery, CSRF header + Tailscale-owner guard | PR 1 | sonnet | `app/api/services/*`, `lib/auth.ts` |
| T10 | Services UI: list, add (discovery), edit, remove | T9 | sonnet | `app/services/*` |
| R3 | Review PR 3 | T8–T10 | opus | — |
| **PR 4 — Alerting** |||||
| T11 | Rule engine: defaults, overrides, state machine, persistence, `alerts.json` | PR 1 | opus | `lib/alerts/*` |
| T12 | Notifiers: Telegram (format, grouping, resolved), test send | T11 | sonnet | `lib/alerts/notify/*` |
| T13 | Alerts + Settings pages, mute, alerts write API | T11, T12 | sonnet | `app/alerts`, `app/settings` |
| R4 | Review PR 4 | T11–T13 | opus | — |
| **PR 5 — AI hooks** |||||
| T14 | Webhook channel, read-only token, `POST /api/alerts/events` (source `ai`) | PR 4 | sonnet | `lib/alerts/notify/webhook.ts`, `app/api/*` |
| T15 | Docs: README + `docs/ai-monitoring.md` | T14 | haiku | docs |
| R5 | Review PR 5 | T14–T15 | opus | — |

Tasks without dependencies on each other run in parallel: T1 ∥ T2 ∥ T5, T8 ∥ T9, and so on.
PRs are stacked: each branch starts from the previous one.
