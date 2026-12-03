# Development and testing

This document tells how to run Obsy locally, how to test it, and which rules the code follows.

## 1. Local setup

1. Install Node.js 22 (≥ 22.5, for `node:sqlite`) and Docker.
2. Install the packages: `npm install`.
3. Start the development server: `npm run dev`.
4. Open `http://localhost:3000`.

On a development machine, Obsy uses `~/.config/obsy` as its config directory. To use another folder, set `OBSY_CONFIG_DIR`:

```bash
OBSY_CONFIG_DIR=./.obsy-dev npm run dev
```

To test the v1 migration one time:

```bash
OBSY_APPS_CONFIG_PATH=./config/apps.json npm run dev
```

On macOS there is no `/proc`. The host sampler falls back to the `os` module for memory and to `ps` for processes. Some host values are less precise than on Linux.

> **Before you change code:** this Next.js version has breaking changes. Read the relevant guide in `node_modules/next/dist/docs/` first (see `AGENTS.md`).

## 2. Scripts

| Command | Effect |
| --- | --- |
| `npm run dev` | Development server |
| `npm run build` | Production build (standalone output) |
| `npm start` | Start the production build |
| `npm run typecheck` | `tsc --noEmit` (run `npx next typegen` first on a clean checkout) |
| `npm test` | `vitest run` |

## 3. Tests

Vitest runs `lib/**/*.test.ts` and `app/**/*.test.ts` (see `vitest.config.mts`). The `@` alias points to the repository root.
There are about 50 test files. Each module has its tests next to it.

| Area | Test files (examples) | What they cover |
| --- | --- | --- |
| Config | `lib/config/validate.test.ts`, `file-store.test.ts`, `migrate.test.ts`, `services.test.ts`, `types.test.ts` | Validation messages, atomic save, backups, reload on change, last valid value, v1 migration |
| Collector | `collector.test.ts`, `scheduler.test.ts`, `minute.test.ts`, `checks.test.ts`, `host.test.ts`, `apps.test.ts`, `restart.test.ts` | Job timing, overlap, minute roll-up, check scheduling and streaks, app ids |
| Store | `lib/store/store.test.ts` | Schema, inserts, history buckets, roll-up, retention, uptime |
| Status | `lib/status/status.test.ts` | `/api/status` and `/api/history` builders |
| Alerts | `engine.test.ts`, `rules.test.ts`, `metrics.test.ts`, `queue.test.ts`, `config.test.ts`, `ai-events.test.ts`, `notify/format.test.ts`, `notify/telegram.test.ts`, `notify/webhook.test.ts`, `integrations.test.ts` | State machine, overrides, mutes, hysteresis, grouping, retries, Telegram format and quiet hours, webhook signature |
| Logs | `lib/logs/*.test.ts`, `lib/logs/view/*.test.ts` | Parsing, filters, limits, cache, metrics, percentiles, page helpers |
| Services | `lib/services/*.test.ts`, `lib/docker-discovery.test.ts`, `lib/docker-network.test.ts` | Mutations, versioned saves, discovery, reachability |
| API | `app/api/route-access.test.ts`, `read-access.test.ts`, `status/route.test.ts`, `history/route.test.ts`, `metrics/route.test.ts`, `services/route.test.ts`, `alerts/alerts.test.ts` | Guards on every route, response shapes |
| UI | `app/components/charts/helpers.test.ts`, `app/(dashboard)/services/form-model.test.ts`, `app/globals-css.test.ts` | Chart math, form model, CSS braces |
| Auth | `lib/auth.test.ts` | Write guard, bearer checks |

### 3.1 Test helpers

| File | Content |
| --- | --- |
| `lib/collector/testing.ts` | A test services config, fake system metrics, fake Docker runner |
| `lib/alerts/testing.ts` | Cycle events, a recording notifier, an engine on a fake clock |
| `lib/logs/testing.ts` | A fake `docker logs` process |
| `lib/docker-discovery.fixtures.ts` | Sample `docker ps` and `docker inspect` output |

### 3.2 How the code is made testable

Each stateful module takes its dependencies as options, with production defaults:

```ts
createCollector({ now, timers, runDocker, checks, host, getConfig, openStore, readLogMetrics, intervals });
createAlertEngine({ queue, now, openStore, log });
createNotificationQueue({ notifiers, windowMs, retryDelaysMs, timers, now });
createCheckRunner({ now, timers, random, getStore, runHttp, runTcp, readTls });
createConfigFile({ fileName, validate, defaultValue, dir, watch, now, log });
openStore(":memory:");
```

Tests pass a fake clock, fake timers and fake Docker runners. No test needs Docker or an external network. (`lib/collector/checks.test.ts` starts real HTTP and TCP servers on `127.0.0.1`.)

## 4. Coding rules

| Rule | Reason |
| --- | --- |
| Do not add npm dependencies. | Design goal: small image, small memory. |
| Keep route handlers thin. Put logic in `lib/`. | Logic is testable without HTTP. |
| Use the correct guard on each new route, and add the route to `route-access.test.ts`. | The test fails if a route has no guard. |
| Never accept a container name from the client. Use app ids. | Prevents access to unmonitored containers. |
| Run Docker only through `execFile`/`spawn` with fixed arguments, never a shell. | Prevents command injection. |
| Never put a secret in a log line, an error or an API answer. Show only "set" or "not set". | Secrets stay on the server. |
| Keep stateful singletons on `globalThis` with an `__obsy…` key. | Next.js can load a module more than one time. |
| Call `unref()` on background timers. | A timer must not keep the process alive. |
| Match errors by `name` across modules, not by `instanceof`. | Next.js can duplicate classes across chunks. |
| Treat config values as frozen. Clone before you change them. | The file store deep-freezes them. |
| A reader returns `undefined` for unknown data. Unknown never changes an alert state. | No false alerts during outages. |
| Validation messages use JSON paths, ready to show. | The UI and the logs show them as they are. |
| Write comments that explain **why**, not what. | The code says what. |

## 5. How to add things

### 5.1 A new alert metric

1. Add the id to `METRIC_IDS` and a definition to `METRICS` in `lib/alerts/metrics.ts` (label, unit, scope, defaults, hysteresis, `needsDocker`).
2. Add a case to `readMetric()`. Return `undefined` when the data is unknown.
3. If the data is new, add it to `CycleEvent` in the collector.
4. Add tests in `metrics.test.ts` and `engine.test.ts`.
5. The Alerts page lists it automatically (from `catalogue`).

### 5.2 A new default rule

1. Add an entry to `DEFAULT_RULES` in `lib/alerts/defaults.ts` (id, name, severity, `thresholdEditable`, parts, message).
2. Add tests in `rules.test.ts` and `engine.test.ts`.
3. Update the table in [business: alerting](../business/04-alerting.md#2-the-default-rules).

### 5.3 A new check type

1. Add the type to `lib/config/types.ts` and its validation to `lib/config/validate.ts`.
2. Add a runner to `lib/collector/probe.ts` and call it in `execute()` in `checks.ts`.
3. Add the fields to the service form model and form.
4. Update [configuration](03-configuration.md#3-servicesjson).

### 5.4 A new notifier

1. Implement `Notifier` (`name`, `deliver(batch)`). Throw on a failure that is worth a retry.
2. Add it to the list in `lib/alerts/runtime.ts`.
3. Add its status to `/api/settings` and the Settings page. Never expose its secrets.

### 5.5 A new database table or column

1. Append a new SQL string to `MIGRATIONS` in `lib/store/schema.ts`. Never change an existing entry.
2. For a time series, add a `Desc` and add it to `DESCS` in `lib/store/schema.ts`. Then the hourly roll-up and retention include it.
3. For history, add a query method in `lib/store/store.ts`. Each history query is written by hand.
4. Add the table to `ALL_TABLES`, so that Settings shows its row count.

### 5.6 A new API route

1. Make `app/api/<path>/route.ts` with `export const runtime = "nodejs"` and `export const dynamic = "force-dynamic"`.
2. Call the correct guard first (`checkReadAccess`, `rejectBearer` or `checkWriteAccess(request, "<action>")`).
3. Add the route to `app/api/route-access.test.ts`.
4. Document it in the [API reference](09-api-reference.md).

## 6. Documentation rules

- Update these documents in the same pull request as the code change.
- Use the [writing style](../README.md#writing-style) of this documentation.
- Diagrams are Mermaid blocks, so that GitHub shows them and they stay in text.
