# Glossary

This glossary defines the terms that the Obsy documentation uses.
Each term has one meaning only.

| Term | Meaning |
| --- | --- |
| **Active alert** | An alert in the state PENDING or FIRING. |
| **AI event** | An alert that an external AI agent raises through `POST /api/alerts/events`. Its source is `ai`. |
| **AI token** | The secret `OBSY_AI_TOKEN`. It lets an agent raise and resolve AI events. It cannot read data. |
| **Alert** | A message that tells the owner that a condition is true, for example "Host RAM is above 90 %". |
| **Alert event** | One row in the `alert_events` table. It records one alert from start to end. |
| **Alert instance** | One rule applied to one target. Example: rule `host-memory` on target `host`. The code calls it `RuleInstance`. |
| **Alert state** | The current state of an alert instance: OK, PENDING or FIRING. The table `alert_state` keeps it. |
| **App** | One monitored container, as the dashboard shows it. Each app has an **app id**. |
| **App id** | The identifier of one monitored container. The main container of a service has the service id. Other containers get `<serviceId>-<role>` or `<serviceId>-<container>`. The Logs API and the restart action use app ids. |
| **Backup** | A copy of a JSON config file. Obsy writes it into `backups/` before each save. It keeps the last 10. |
| **Channel** | A destination for notifications: Telegram or webhook. |
| **Check** | A test that Obsy runs on a schedule against an endpoint. Types: `http` and `tcp`. |
| **Check result** | The outcome of one run of a check: ok or failed, latency, status code, error. |
| **Collector** | The background part of Obsy that gathers data. It runs inside the Next.js server process. |
| **Config directory** | The folder that holds all Obsy state: `~/.config/obsy` on the host, `/config` in the container. |
| **Container** | A Docker container. In `services.json`, a container has a `name` and a `role`. |
| **Custom rule** | An alert rule that the owner adds in `alerts.json` (or on the Alerts page). |
| **Cycle** | One run of the snapshot job, every 15 seconds. The alert engine evaluates the rules after each cycle. |
| **Default rule** | One of the 12 built-in alert rules. They apply to the host and to every service with no configuration. |
| **Discovery** | The function that lists running containers that Obsy does not monitor yet. |
| **Docker socket** | The file `/var/run/docker.sock`. Obsy uses it to talk to Docker. |
| **Dry run** | A validation of an edit that does not save anything (`POST /api/services/validate`). |
| **Episode** | One period during which an alert instance is PENDING or FIRING, from start to resolution. |
| **Firing** | The alert state in which the condition is true for the full `for` duration. Obsy sends a notification. |
| **`for` duration** | How long a condition must stay true before the alert fires. Example: `5m`. |
| **Heartbeat** | A `tick` line that a worker container writes to its log every 30 seconds. |
| **History** | The time series that Obsy keeps in SQLite (1-minute rows and hourly roll-ups). |
| **Host** | The VPS on which Obsy and the monitored containers run. |
| **Hourly roll-up** | A row that summarizes one hour of 1-minute rows: average, minimum, maximum, count. |
| **Hysteresis** | A small margin that a value must pass before a firing alert counts as false. It stops alerts that flap. Example: an "above 90 %" alert resolves at or below 88 %. |
| **Incident** | An alert event as the UI shows it (Overview "Recent incidents", Alerts "History"). |
| **Live tail** | A stream of new log lines of one container, sent to the browser in the Server-Sent Events format. The browser reads it with `fetch`. |
| **Log metrics** | Numbers that Obsy computes from container log lines: requests per minute, error rate, p50, p95, heartbeat age. |
| **Main container** | The first `web` container of a service, else its first container. Its app id is the service id. |
| **Migration (config)** | The one-time conversion of the old v1 `apps.json` into `services.json`. |
| **Migration (database)** | A schema change of `obsy.db`, controlled by SQLite `user_version`. |
| **Mute** | A setting that stops notifications for a rule, a service or both, for a time. The alert state still changes. |
| **Notifier** | The code that delivers notifications to one channel: `LogNotifier`, `TelegramNotifier`, `WebhookNotifier`. |
| **Notification** | One message about one alert instance: kind `firing`, `resolved` or `reminder`. |
| **Notification queue** | The code that groups notifications for 10 seconds and retries failed deliveries. |
| **Override** | An entry in `alerts.json` that changes a default rule (enabled, threshold, `for`, severity), for all targets or for one service. |
| **Owner login** | The Tailscale login in `OBSY_OWNER_LOGIN`. When it is set, only this login can change Obsy. |
| **p50, p95** | The 50th and 95th percentile of request durations, by the nearest-rank method. |
| **Pending** | The alert state in which the condition is true but the `for` duration is not complete. |
| **Quiet hours** | A daily time window in which Telegram holds non-critical notifications and sends a summary at the end. |
| **Read token** | The secret `OBSY_API_TOKEN`. It lets a script call the read endpoints. It cannot change anything. |
| **Reminder** | A repeated notification for a critical alert that stays FIRING. Default interval: 6 hours. |
| **Resolved** | The end of an episode: the condition was false on 2 cycles in a row. The alert goes back to OK. "Resolved" is not a stored state. |
| **Retention** | How long Obsy keeps data: 7 days of 1-minute rows, 90 days of hourly rows, 365 days of alert events. |
| **Role** | The function of a container in a service: `web`, `worker` or `other`. |
| **Scheduler** | The small job runner inside the collector. It runs each job at a fixed interval, never twice at the same time. |
| **Service** | A group of containers and checks that together make one application. Defined in `services.json`. |
| **Severity** | The importance of an alert: `info`, `warning` or `critical`. |
| **Snapshot** | The latest in-memory reading of the host and the containers. `/api/metrics` returns it. |
| **Status page** | The Overview page (`/`). It shows the overall status, services, uptime and incidents. |
| **Target** | The thing that an alert instance watches: `host`, `<serviceId>`, `<serviceId>:<container>` or `<serviceId>:<checkId>`. If a check id is the same as a container name of the service, the check target is `<serviceId>:check-<checkId>`. |
| **Tailscale** | A private network (VPN). Obsy is reachable only through it. |
| **Uptime** | The share of time a service was up. With checks: successful checks divided by all checks. Without checks: the lowest share, over the containers of the service, of samples in which the container ran. |
| **Version (config)** | The first 16 hex characters of the SHA-256 hash of `services.json`. The UI uses it to detect a conflict. |
| **Webhook** | An HTTP POST that Obsy sends to a URL for each batch of notifications. It carries an HMAC signature when `OBSY_WEBHOOK_SECRET` is set. |
| **Worker** | A container with the role `worker`. Obsy watches its heartbeat. |
| **Write guard** | The check that every changing endpoint runs: custom header, no bearer token, optional owner login. |
