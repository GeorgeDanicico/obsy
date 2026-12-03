# Features

This document lists all features of Obsy, page by page.
It tells what a user sees and what a user can do.
It does not tell how the code works. For that, read the [technical documentation](../technical/01-architecture.md).

## 1. Navigation

The dashboard has a sidebar with six pages.

```mermaid
flowchart LR
    Nav((Sidebar)) --> O["Overview  /"]
    Nav --> S["Services  /services"]
    Nav --> H["Host  /host"]
    Nav --> L["Logs  /logs"]
    Nav --> A["Alerts  /alerts"]
    Nav --> T["Settings  /settings"]
    S --> SD["Service detail  /services/[id]"]
    S --> SN["Add service  /services/new"]
    SD --> SE["Edit service  /services/[id]/edit"]
    SD -.->|link with filter| L
```

Each page has its own URL. You can bookmark a page, share a link, and use the browser "back" button.
The pages refresh their data automatically. They stop when the browser tab is hidden, and continue when it is visible again.

## 2. Overview (status page)

The Overview page answers one question: "Is everything OK now?"

| Part | What it shows |
| --- | --- |
| **Banner** | The overall status. The texts are "All systems operational", "N services degraded", "N services down or degraded", "Waiting for the first measurements" or "No services configured". Below the text, the banner names each service that is down or degraded (with a link), or shows "X of Y services up". |
| **Active alerts strip** | Shown only when alerts are firing. It takes the firing alerts from the recent incidents (the last 10 alert events). Each item shows the target, the message and the start time. The items are not links. |
| **Services list** | One row per service: status dot, uptime for 24 hours, 7 days and 30 days, a strip of 90 daily uptime bars, and a 24-hour response-time sparkline. When the service has no response-time data, the row shows CPU and memory now in place of the sparkline. |
| **Host cards** | CPU, memory, network and disk now, each with a 24-hour sparkline from the history. |
| **Recent incidents** | The last 10 alert events, with duration and state. AI events have an "AI" badge. |
| **Collector footer** | When the last data was collected. |

The page refreshes every 15 seconds.

**Service status rules.** The status of a service is the worst status of its containers and its checks:

| Status | Meaning |
| --- | --- |
| **Up** | All containers are live and all checks pass. |
| **Degraded** | A container runs, but its Docker healthcheck is "unhealthy". |
| **Down** | A container is stopped or missing, or the last run of a check of the service failed. A failed check always makes the service Down, not Degraded. |
| **Unknown** | Obsy has no data (for example, Docker is not reachable). |

The overall status is the worst known status of all services. A service with no data does not hide the status of the others.

**Uptime rules.** For a service with checks, uptime is the number of successful check runs divided by all check runs.
For a service without checks, Obsy calculates, for each container, the share of samples in which it ran. The uptime of the service is the lowest of these values.

## 3. Services

### 3.1 Services list (`/services`)

This page lists all monitored services with their status.
You can do these actions on it:

- Open a service.
- Add a service.
- Change the order of the services (the order on the Overview page follows it).

### 3.2 Add service (`/services/new`)

This page helps you add a service without editing a file.

1. Obsy shows the **discovered containers**: running containers that it does not monitor yet.
2. Obsy groups containers of one Docker Compose project into one suggested service.
3. For each container with a published port, Obsy suggests an HTTP check with a URL that it can reach.
4. If Obsy cannot reach the port, it tells you why and uses the Docker healthcheck instead.
5. You select a suggestion, or you enter the service by hand.
6. Obsy validates the form while you type. It shows each problem next to its field.
7. You save. Obsy writes the service into `services.json`.

### 3.3 Service detail (`/services/[id]`)

This page shows everything about one service.

| Part | What it shows |
| --- | --- |
| **Range picker** | 1 hour, 24 hours, 7 days or 30 days. All charts follow it. |
| **Charts** | Response time (first check), uptime bars (when the service has no check), CPU per container, memory per container (with the limit), requests per minute, error rate (share of 5xx), p95 latency. |
| **Containers** | Image, uptime, restarts, health, CPU, memory. A **Restart container** button for each container. |
| **Checks** | Last result, last error, latency, status code. |
| **Request metrics** | Request numbers from the logs, per route. |
| **Logs** | A link to the Logs page with this service selected. |
| **Edit** | A link to the edit page. |

**Restart a container.** Click **Restart container**, then confirm.
Obsy runs `docker restart` on this container only.
The owner can turn this feature off with `OBSY_DISABLE_RESTART=true`. Then the button is disabled.

### 3.4 Edit service (`/services/[id]/edit`)

On this page you can change:

- The name, the id, the color (accent) and the port of the service.
- The containers and their roles (`web`, `worker`, `other`).
- The checks: type (HTTP or TCP), URL or host and port, interval, timeout, method, expected status range, maximum response time, text that the body must contain.
- Log metrics on or off, and a mute for all alerts of the service.

You can also remove the service.

If another person (or a hand edit) changed `services.json` after you opened the page, Obsy refuses your save.
It shows the current version so that you can load it again. This stops one edit from deleting another edit.

## 4. Host (`/host`)

This page shows the VPS itself.

| Part | What it shows |
| --- | --- |
| **Charts** | CPU, memory, disk, network (received and sent per second) and load average, with a range picker (1 h, 24 h, 7 d, 30 d). Each chart shows the average and the minimum-maximum band. |
| **Top processes** | The processes that use the most CPU and the most memory, with their command line. |

Obsy reads the process list only while somebody looks at the dashboard. This saves resources.

## 5. Logs (`/logs`)

This page shows the log lines of the monitored containers. Obsy reads them from Docker when you ask.

| Function | How to use it |
| --- | --- |
| **Select an app** | Select one container (app). |
| **Time range** | 15 minutes, 1 hour, today, or 3 days. |
| **Level** | The lowest level to show: debug, info, warn, error. |
| **Search** | Text search, at most 100 characters. |
| **Request id** | Paste a request id (the code after `ref` in an error message). Obsy searches **all** configured containers over the last 3 days. |
| **Row details** | Click a row to see the full JSON and the spans, slowest first. |
| **Live** | Turn on Live to see new lines of one app as they come (newest on top, at most 1000 lines kept). Pause and continue are available. Live stops after 15 minutes, or after the tab is hidden for 1 minute. |
| **Shareable link** | All filters are in the URL, for example `/logs?container=web&since=1h&level=warn`. |
| **Request metrics table** | At the top: requests per minute, error rate, 429 count, p50 and p95, per route, for the last 15 minutes. |

Log lines can contain user data. Keep Obsy on the private network.

## 6. Alerts (`/alerts`)

This page shows and controls the alerts. The [alerting document](04-alerting.md) explains the rules.

| Part | What you can do |
| --- | --- |
| **Active alerts** | See all firing and pending alerts, their value and duration. Mute one. |
| **Rules** | See all rules, grouped by host and by service. For each rule: turn it on or off, change the threshold, the duration and the severity, for all targets or for one service. Mute a rule or a service for 1 hour, 8 hours, 24 hours, or until the alert resolves. |
| **Add rule** | Make a custom rule: select a metric from a list, a comparison (above or below), a number, a duration, a severity, and optionally one service. |
| **Send test notification** | Send a test message to all channels. See the result of each channel. |
| **Incident history** | All past alert events, with filters (state, service, source). |

## 7. Settings (`/settings`)

This page shows the configuration and the health of Obsy itself. It never shows a secret value.

| Part | What it shows or lets you do |
| --- | --- |
| **Telegram** | Whether the bot token and chat id are set, the bot name (from Telegram), the masked chat id, the last message sent, the last error, and the notifications held during quiet hours. You can turn Telegram on or off, turn "notify when resolved" on or off, set quiet hours, and set the reminder interval. Note: "notify when resolved" and the reminder interval apply to all channels (Telegram, webhook and server log), not only to Telegram. A test button sends a test message. |
| **AI & integrations** | Whether `OBSY_API_TOKEN`, `OBSY_AI_TOKEN` and `OBSY_WEBHOOK_SECRET` are set (yes or no only). The webhook origin, its events, whether it is signed, the last delivery and the last error. A test button. |
| **Access** | Whether changes are restricted to the owner's Tailscale login. |
| **Config files** | The path and the status of `services.json` and `alerts.json`. If a hand edit made a file invalid, Obsy shows the error with the line number. Obsy keeps using the last valid version. |
| **Storage** | The database path, its size, the number of rows per table, and the retention. |
| **Collector** | The time of the last snapshot, the last history write and the last log-metrics read. The errors of each job. |
| **Obsy process** | Memory (RSS), uptime, version, Node.js version. |

## 8. Notifications

Obsy sends notifications to these channels:

| Channel | Content | Configuration |
| --- | --- | --- |
| **Telegram** | One message per batch. A red mark for firing, a green mark for resolved, with the duration. A link to the page of the problem when `OBSY_PUBLIC_URL` is set. AI events have a robot mark. | `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` in `secrets.env`; options in `alerts.json` or on the Settings page. |
| **Webhook** | One JSON POST per batch. For an AI triage program or any other receiver. Obsy signs it only when `OBSY_WEBHOOK_SECRET` is set. | `channels.webhook` in `alerts.json`; `OBSY_WEBHOOK_SECRET` to sign. |
| **Server log** | One line per notification in the container log. Always on. | None. |

Example of a Telegram message:

```text
🔴 CRITICAL · Expense Tracker · check home is down
Expense Tracker · check home: check "home" failed 2× in a row
Since 14:28 · production-vps
Open: https://vps.tailnet.ts.net/services/expense-tracker
```

When the alert resolves, Obsy sends a second message:

```text
✅ RESOLVED · Expense Tracker · check home is back up (down 4 min)
Resolved 14:32 · production-vps
```

The "Open" line is there only when `OBSY_PUBLIC_URL` is set.

## 9. Integrations for scripts and AI agents

| Integration | What it gives | Secret |
| --- | --- | --- |
| **Read API** | `GET` access to status, history, alerts, logs and metrics with `Authorization: Bearer <token>`. | `OBSY_API_TOKEN` |
| **AI events** | An agent can raise its own alert (for example "disk full in about 3 weeks") and resolve it later. The alert goes to Telegram and to the history like any other alert, with an "AI" badge. At most 10 new AI events per hour. | `OBSY_AI_TOKEN` |
| **Webhook** | Obsy sends each alert to a URL. A program can start an AI triage there. | `OBSY_WEBHOOK_SECRET` |

The [AI monitoring guide](../ai-monitoring.md) gives the full details and a suggested safe setup.

## 10. Configuration by hand

All configuration is in two JSON files in the config directory. You can edit them with a text editor.

- Obsy sees the change in less than one second and loads it. You do not need to restart Obsy.
- If your edit is not valid, Obsy keeps the last valid version. It shows the error with the line number on the Settings page and in the log.
- Before each save from the UI, Obsy keeps a backup. It keeps the last 10 backups of each file.

The [configuration document](../technical/03-configuration.md) gives the full format of the files.
