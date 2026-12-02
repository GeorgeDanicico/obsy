# Architecture

This document gives the structure of Obsy: its components, how they run, and where their code is.
Read it first, before the other technical documents.

## 1. Technology

| Item | Choice | Reason |
| --- | --- | --- |
| Runtime | Node.js 22 | It contains `node:sqlite`. No database package is necessary. |
| Framework | Next.js 16 (App Router), React 19 | One process serves the UI and the API. |
| Language | TypeScript (strict) | |
| Database | SQLite through the built-in `node:sqlite` (`DatabaseSync`) | No dependency, one file, small memory use. |
| Charts | Hand-written SVG components | No chart library. The bundle stays small. |
| Tests | Vitest | |
| Dependencies | `next`, `react`, `react-dom` only | Design goal: no new npm dependencies. |
| Packaging | Docker image (multi-stage, Alpine, Next.js standalone output) | |

> **Note:** This Next.js version has breaking changes compared to older versions.
> Before you change code, read the guides in `node_modules/next/dist/docs/` (see `AGENTS.md`).

## 2. Context

```mermaid
flowchart LR
    subgraph Host["VPS host"]
        proc["/proc and / (read-only mounts)"]
        sock["/var/run/docker.sock"]
        cfg["~/.config/obsy (read-write mount)"]
        subgraph ObsyC["Obsy container (uid 1000, 192 MB)"]
            Next["Next.js server<br/>node server.js"]
        end
        Apps["Monitored containers"]
        Recv["Optional webhook receiver"]
    end
    Browser["Browser on the tailnet"] -->|"HTTPS via tailscale serve → 127.0.0.1:3001"| Next
    Agent["Script / AI agent"] -->|"Bearer token"| Next
    Next -->|read| proc
    Next -->|docker CLI| sock
    sock --- Apps
    Next -->|read/write| cfg
    Next -->|HTTP/TCP checks| Apps
    Next -->|"sendMessage (outbound HTTPS)"| TG["api.telegram.org"]
    Next -->|"signed POST"| Recv
```

Obsy is one process. It has no external database, no message broker and no separate worker.

## 3. Components

```mermaid
flowchart TB
    subgraph Process["One Node.js process"]
        direction TB
        Instr["instrumentation.ts<br/>register()"]
        subgraph Background["Background (started at boot)"]
            Col["Collector<br/>lib/collector"]
            Chk["Check runner<br/>lib/collector/checks.ts"]
            Eng["Alert engine<br/>lib/alerts"]
            Q["Notification queue<br/>lib/alerts/queue.ts"]
            N["Notifiers<br/>log · Telegram · webhook"]
        end
        subgraph Shared["Shared services (singletons on globalThis)"]
            Cfg["Config files<br/>lib/config"]
            Store["SQLite store<br/>lib/store"]
            Logs["Log service<br/>lib/logs"]
        end
        subgraph Web["Request handling"]
            API["Route handlers<br/>app/api/**"]
            Pages["Pages (client components)<br/>app/(dashboard)/**"]
            Auth["Guards<br/>lib/auth.ts"]
        end
    end
    Instr --> Col
    Instr --> Eng
    Col --> Chk
    Col -- "onCycle (every 15 s)" --> Eng
    Eng --> Q --> N
    Col --> Store
    Chk --> Store
    Eng --> Store
    Col --> Logs
    Col --> Cfg
    Eng --> Cfg
    API --> Auth
    API --> Col
    API --> Store
    API --> Cfg
    API --> Logs
    API --> Eng
    Pages -- "fetch / polling" --> API
```

| Component | Folder | Responsibility | Document |
| --- | --- | --- | --- |
| Boot hook | `instrumentation.ts` | Starts the alert engine and the collector one time, in the Node.js runtime only. | This document, section 5 |
| Config | `lib/config/` | Reads, validates, watches and saves the JSON files. Migrates v1. | [Configuration](03-configuration.md) |
| Collector | `lib/collector/` | Gathers host and container metrics every 15 s, runs HTTP/TCP checks, writes history. | [Collector](04-collector.md) |
| Store | `lib/store/` | SQLite schema, inserts, history queries, roll-ups, retention. | [Storage](05-storage.md) |
| Alert engine | `lib/alerts/` | Expands rules, evaluates them, keeps state, queues notifications, delivers them. | [Alert engine](06-alert-engine.md) |
| Logs | `lib/logs/` | Reads `docker logs`, filters lines, streams live tails, computes log metrics. | [Logs](07-logs.md) |
| Service edits | `lib/services/`, `lib/docker-discovery.ts`, `lib/docker-network.ts` | Changes `services.json` safely, discovers containers, finds reachable URLs. | [Service management](08-service-management.md) |
| Status | `lib/status/` | Builds the `/api/status` and `/api/history` answers. | [API reference](09-api-reference.md) |
| Guards | `lib/auth.ts` | Read guard, write guard, bearer-token checks. | [API reference](09-api-reference.md#2-access-guards) |
| API | `app/api/` | Route handlers. Thin: they call `lib/`. | [API reference](09-api-reference.md) |
| UI | `app/(dashboard)/`, `app/components/` | Pages, charts, forms. | [Frontend](10-frontend.md) |

## 4. Code layout

```text
obsy/
├── instrumentation.ts        # boot hook: starts collector + alert engine
├── next.config.ts            # standalone output, no x-powered-by
├── Dockerfile                # 3 stages: deps → builder → runner
├── docker-compose.yml        # mounts, user, memory limit, env file
├── config/                   # examples only (services.example.json, v1 apps.json)
├── docs/                     # this documentation
├── app/
│   ├── layout.tsx            # root HTML layout
│   ├── globals.css           # all styles (no CSS framework)
│   ├── (dashboard)/          # pages that share the sidebar shell
│   │   ├── page.tsx          #   /           Overview (status page)
│   │   ├── services/         #   /services, /services/new, /services/[id], /services/[id]/edit
│   │   ├── host/             #   /host
│   │   ├── logs/             #   /logs
│   │   ├── alerts/           #   /alerts
│   │   └── settings/         #   /settings
│   ├── api/                  # route handlers (see API reference)
│   └── components/           # shared UI: shell, charts, alerts views, polling hook
└── lib/
    ├── auth.ts               # guards
    ├── config/               # config dir, file store, validation, migration
    ├── collector/            # scheduler, host, docker, checks, minute aggregator
    ├── store/                # SQLite store
    ├── alerts/               # rules, engine, queue, notifiers, AI events
    ├── logs/                 # docker logs reads, tails, metrics, view helpers
    ├── services/             # services.json mutations, versioned saves
    ├── status/               # /api/status and /api/history builders
    ├── docker-discovery.ts   # unmonitored container discovery
    └── docker-network.ts     # how Obsy can reach a container port
```

Each module in `lib/` has tests next to it (`*.test.ts`).

## 5. Runtime model

### 5.1 Boot sequence

Next.js calls `register()` in `instrumentation.ts` one time when the server starts.

```mermaid
sequenceDiagram
    autonumber
    participant Next as Next.js server
    participant I as instrumentation.ts
    participant AE as Alert runtime
    participant C as Collector
    Next->>I: register()
    I->>I: Stop if NEXT_RUNTIME ≠ "nodejs"
    I->>I: Stop if NEXT_PHASE = "phase-production-build"
    I->>I: Dynamic import of lib/collector/collector and lib/alerts/runtime
    I->>AE: startAlertEngine(getCollector())
    AE->>AE: engine.load(): open obsy.db, load alert_state
    AE->>C: collector.onCycle(listener)
    I->>C: startCollector() (first snapshot not awaited)
    C->>C: scheduler.start(), checks.start(), open store
    C->>C: run "snapshot" now, then "maintenance"
    I-->>Next: return (server accepts requests)
```

Important details:

- The alert engine subscribes **before** the collector starts. So the engine sees the first cycle.
- `startCollector()` returns at once. It does not wait for the first snapshot, which can take seconds. `register()` must return before the server accepts requests.
- The dynamic imports keep Node-only code (`node:sqlite`, `child_process`) out of any edge bundle.
- During `next build`, `register()` does nothing. Otherwise the build would migrate config and call Docker.

### 5.2 Singletons

Next.js can load a module more than one time (development reloads, separate bundles).
Obsy keeps each stateful service in one object on `globalThis`, so that there is only one per process. The main keys are:

| Key on `globalThis` | Object | Created by |
| --- | --- | --- |
| `__obsyCollector` | The collector | `getCollector()` |
| `__obsyAlertEngine` | The alert runtime (engine, queue, notifiers) | `getAlertEngine()` |
| `__obsyStore` | The SQLite store | `getStore()` |
| `__obsyConfigFiles` | One `ConfigFile` per JSON file path | `sharedConfigFile()` |
| `__obsyServicesEnsured` | The "make sure `services.json` exists" promise | `ensureServicesConfig()` |
| `__obsyServicesLock` | The mutex for `services.json` writes | `withServicesLock()` |
| `__obsyAlertsEditQueue` | The queue that runs `alerts.json` edits one after the other | `lib/alerts/edit.ts` |
| `__obsyDiscovery` | The Docker discovery cache | `lib/docker-discovery.ts` |
| `__obsyTelegramVerify` | The 10-minute cache of the Telegram bot check | `lib/alerts/verify-cache.ts` |

### 5.3 Timers

All background timers use `unref()`. A timer never keeps the process alive.
The collector scheduler never runs two runs of the same job at the same time. A tick that finds the job still running is skipped and counted.

### 5.4 Failure isolation

Each part continues when another part fails:

| Failure | Effect |
| --- | --- |
| `obsy.db` cannot be opened | The collector and the alert engine continue in memory. They retry every 5 minutes. History is not recorded meanwhile (the last 2 minutes are kept in a buffer). |
| Docker is not reachable | Containers show "unknown". Host metrics continue. Container and log-metric alerts keep their state. "Docker unreachable", the host rules and the check rules continue to work. |
| `services.json` is invalid | Obsy uses the last valid version and reports the error. |
| A collector job throws | The scheduler records the error and logs it at most once a minute. The next tick runs normally. |
| An alert listener throws | The collector logs it at most once a minute and continues. |
| Telegram is down | The queue retries for about one hour. The webhook and the log notifier are independent. |

## 6. Design decisions

| Decision | Reason |
| --- | --- |
| One background collector, cached snapshot | v1 ran Docker commands for each browser tab every 5 s. Now 5 tabs cost the same as 1. |
| JSON files as source of truth | A person can read and edit them. The UI and hand edits both work. Backups are simple. |
| SQLite through `node:sqlite` | No dependency, a few MB of memory. Charts read from disk on request. |
| No chart library | Small bundle, full control of the look. |
| The Overview is the status page | Decision 1 of the v2 plan: no separate status page. |
| The Telegram token is in `secrets.env`, not in the UI | Decision 2 of the v2 plan. A secret never goes through the browser. |
| Retention 7 days at 1 minute plus 90 days hourly | Decision 3 of the v2 plan. The plan estimates the database at under about 20 MB. |
| Changes restricted to the owner's Tailscale login (optional) | Decision 4 of the v2 plan. Only the owner can change Obsy, even when other people are on the tailnet. |
| Separate read and AI tokens; tokens never write | Least privilege for automated clients. |
| Pure functions with injected dependencies | Each module takes `now`, timers, runners and stores as options. Tests replace them. |

The full list of v2 decisions is in [the v2 plan](../plans/monitoring-v2.md#10-decisions-confirmed-2026-11-27).
