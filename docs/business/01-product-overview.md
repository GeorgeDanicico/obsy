# Product overview

This document tells what Obsy is, which problem it solves, and for whom.
It does not explain the code. For the code, read the [technical documentation](../technical/01-architecture.md).

## 1. The problem

One person runs a VPS. The VPS runs several applications in Docker containers.
Examples: an expense tracker (a web container and a worker container), a database, and other small apps.

This person must know these things at all times:

- Do all applications work?
- Is the server healthy (CPU, memory, disk)?
- When did a problem start, and when did it stop?
- What do the application logs say about a failed request?

Without a tool, the person must connect with SSH and run commands such as `docker ps`, `docker stats` and `docker logs`.
The person also does not know about a problem until a user reports it.

Large monitoring stacks (Prometheus, Grafana, Loki, Alertmanager) solve this problem.
But they use much memory, need much configuration, and are too large for one small VPS.

## 2. The solution

Obsy is one small application that does the monitoring of one VPS.
It runs as one Docker container next to the applications that it monitors.

Obsy does these things:

1. It **measures** the host (CPU, RAM, disk, network, load) and each Docker container (state, CPU, memory, restarts).
2. It **tests** the applications from the outside with HTTP and TCP checks.
3. It **reads** the application logs and computes request numbers (requests per minute, error rate, response time).
4. It **keeps a history** of all numbers in a local database (7 days in detail, 90 days in summary).
5. It **shows** everything on a web dashboard.
6. It **sends alerts** to Telegram when something is wrong, and again when the problem stops.
7. It **lets the owner act**: restart a container, mute an alert, add or change a monitored service.
8. It **lets an AI agent help** through a signed webhook and a read-only API (optional).

```mermaid
flowchart TB
    subgraph Inputs["What Obsy watches"]
        H[Host resources]
        C[Docker containers]
        K[HTTP / TCP checks]
        L[Container logs]
    end
    subgraph Obsy["Obsy (one container, less than 192 MB RAM)"]
        Col[Collect every 15 s]
        DB[(History in SQLite)]
        AE[Evaluate alert rules]
    end
    subgraph Outputs["What the owner gets"]
        D[Dashboard]
        T[Telegram alerts]
        W[Webhook for AI triage]
        A[Read API for scripts]
    end
    H --> Col
    C --> Col
    K --> Col
    L --> Col
    Col --> DB
    Col --> AE
    DB --> D
    AE --> T
    AE --> W
    DB --> A
```

## 3. The users

| User | What the user does with Obsy |
| --- | --- |
| **Owner / operator** | The main user. Opens the dashboard, receives Telegram alerts, adds services, restarts containers, mutes alerts. Usually one person. |
| **Viewer on the tailnet** | Any person on the same Tailscale network. Can see the dashboard. Can change things only if no owner login is set. |
| **Script or AI agent** | An automated client. With the read token it reads status, history, alerts and logs. With the AI token it raises its own alerts. It can never change configuration or restart containers. |

## 4. Goals

| Goal | How Obsy meets it |
| --- | --- |
| Small and cheap to run | One container. Memory limit 192 MB. No extra npm dependencies (only Next.js and React). The database is the SQLite that Node.js 22 contains. |
| No configuration to start | Host monitoring is always on. The 12 default alert rules apply automatically to the host and to each service. |
| Configuration that a person can read | Two JSON files (`services.json`, `alerts.json`). The UI writes them. A person can also edit them by hand. |
| Safe access | Obsy listens on `127.0.0.1` only. Access is through Tailscale. Changes need a special header, and optionally the owner's Tailscale login. |
| No sudo after the install | The config folder belongs to the user. The container runs as that user. |
| Alerts without noise | An alert fires only after its condition is true for a set time. One message on start, one on end. Messages within 10 seconds go in one Telegram message. Missing data never fires an alert. |
| Ready for AI help | Signed webhook, separate read token and AI token, AI events with a badge. |

## 5. Limits (what Obsy does not do)

- Obsy monitors **one host**. It does not collect data from other servers.
- Obsy monitors **Docker containers** only. It does not monitor systemd services directly. (A TCP or HTTP check can test them.)
- Obsy has **no user accounts**. Access control is the network (Tailscale) plus an optional owner login.
- Obsy does **not store logs**. It reads them from Docker when a person asks. Docker keeps the logs.
- Obsy computes log metrics only for applications that write **JSON log lines** with a `request` or `tick` event.
- The AI integration is a **set of hooks**. Obsy does not contain an AI agent. The [AI monitoring guide](../ai-monitoring.md) gives a suggested design.

## 6. Main concepts

These concepts appear in all documents. The [glossary](../glossary.md) gives full definitions.

```mermaid
flowchart LR
    S["Service<br/>(e.g. Expense Tracker)"] --> C1["Container<br/>role: web"]
    S --> C2["Container<br/>role: worker"]
    S --> K1["Check<br/>http: GET /"]
    S --> K2["Check<br/>tcp: port 5432"]
    R["Alert rule<br/>(e.g. Service down)"] -->|applied to each target| I["Alert instance<br/>rule × target"]
    I -->|state| ST["OK → PENDING → FIRING → (resolved) → OK"]
```

- A **service** is one application. It groups its **containers** and its **checks**.
- A service can have containers only, checks only (for example an external web site), or both.
- An **alert rule** watches one metric. Obsy applies each rule to each matching **target** (the host, a service, a container or a check). The result is an **alert instance**.
- Each alert instance has a **state**: OK, PENDING or FIRING. "Resolved" is not a state. It is the step from FIRING back to OK.

## 7. History of the product

| Version | Content |
| --- | --- |
| v1 | A dashboard of a flat list of containers ("apps") in a root-owned `/etc/obsy/apps.json`. Each open browser tab ran Docker commands every 5 seconds. No history. No alerts. |
| v2 | The current version. It came in 5 pull requests: (1) config folder, collector and SQLite history; (2) status page and routes; (3) service management; (4) alerting; (5) AI hooks. The [v2 plan](../plans/monitoring-v2.md) gives the full design. |

Obsy converts a v1 `apps.json` into `services.json` automatically, one time, at the first start.
