# Alerting

This document explains in plain words when Obsy sends an alert, and why.
For the code, read [technical: alert engine](../technical/06-alert-engine.md).

## 1. Principles

Obsy follows these principles for alerts:

1. **No configuration to start.** 12 default rules apply to the host and to each service automatically.
2. **One message at the start, one at the end.** Obsy never sends one message per sample.
3. **A problem must last.** Most rules wait for a duration (`for`) before they fire.
4. **A problem must stop clearly.** An alert resolves only after its condition is false 2 times in a row (30 seconds).
5. **No flapping.** A value near the threshold does not resolve and fire again and again. (Obsy uses a small margin.)
6. **Missing data is not a failure.** If Docker is down, "Docker unreachable" fires, and the container alerts keep their state. Obsy does not send one alert per container. Host and check alerts continue to work.
7. **One outage, one alert.** If a container of a service is down, the checks of the same service do not fire a second "Service down".
8. **Grouping.** Alerts that start within 10 seconds go in one Telegram message.
9. **Restarts do not cause duplicates.** Obsy saves the alert state. After a restart it does not send the same alert again, and it does not forget an alert that is firing.

## 2. The default rules

| Rule | Fires when | Wait (`for`) | Severity | Applies to |
| --- | --- | --- | --- | --- |
| **Service down** | A container is stopped, missing, or its Docker healthcheck is "unhealthy" | 2 cycles (15 s) | critical | Each container of each service |
| | — or a check failed 2 times in a row | none | critical | Each check of each service |
| **Slow responses** | Check response time is above 2000 ms | 5 min | warning | Each check |
| **Restart loop** | The container restarted 3 times or more in 10 minutes | none | critical | Each container |
| **Container memory near limit** | Memory is above 90 % of the container limit | 5 min | warning | Each container that has a memory limit |
| **Worker heartbeat lost** | No `tick` log line for more than 90 s | none | critical | Each container with role `worker` |
| **Error rate** | More than 5 % of requests return 5xx (at least 20 requests in 15 min) | 5 min | warning | Each service with containers |
| **TLS certificate expiring** | The HTTPS certificate expires in less than 14 days | none | warning | Each HTTPS check |
| **Host RAM** | Host memory use is above 90 % | 5 min | critical | The host |
| **Host disk** | Host disk use is above 85 % | none | warning | The host |
| **Host disk critical** | Host disk use is above 95 % | none | critical | The host |
| **Host CPU** | Host CPU use is above 90 % | 10 min | warning | The host |
| **Docker unreachable** | Obsy cannot talk to Docker | 1 min | critical | The host |

You can change each rule: turn it on or off, change the threshold, the duration and the severity.
You can do this for all targets, or for one service only.
The thresholds of "Service down" and "Docker unreachable" are fixed, because they are yes/no conditions.

To turn off all default rules, set `"defaults": false` in `alerts.json`.

## 3. Custom rules

You can add your own rules. A custom rule watches one metric from a fixed list:

| Metric | Meaning | Unit |
| --- | --- | --- |
| `host.cpu.percent` | Host CPU use | % |
| `host.memory.percent` | Host memory use | % |
| `host.disk.percent` | Host disk use | % |
| `host.load1` | 1-minute load average | — |
| `docker.available` | 1 if Docker answers, else 0 | 0/1 |
| `container.running` | 1 if the container runs, else 0 | 0/1 |
| `container.up` | 1 if the container runs and is not unhealthy, else 0 | 0/1 |
| `container.memory.percent_of_limit` | Memory as a share of the container limit | % |
| `container.cpu.percent` | Container CPU (100 % = one core) | % |
| `container.restarts_10m` | Restarts in the last 10 minutes | count |
| `check.ok` | 1 if the last check run passed, else 0 | 0/1 |
| `check.consecutive_failures` | Failed runs in a row | count |
| `check.latency_ms` | Response time of the last run | ms |
| `check.tls_days_left` | Days until the certificate expires | days |
| `service.error_rate` | Share of 5xx responses, last 15 minutes | % |
| `service.p95_ms` | 95th percentile request time, last 15 minutes | ms |
| `service.heartbeat_age_s` | Seconds since the last worker `tick` | s |

Example: "Expense Tracker p95 above 800 ms for 10 minutes":

```json
{
  "rules": [
    { "id": "expense-p95", "name": "Expense Tracker p95 slow", "service": "expense-tracker",
      "metric": "service.p95_ms", "above": 800, "for": "10m", "severity": "warning" }
  ]
}
```

## 4. The life of an alert

Each alert instance (one rule on one target) has a state.

```mermaid
stateDiagram-v2
    [*] --> OK
    OK --> PENDING: condition true
    PENDING --> OK: condition false (no message)
    PENDING --> FIRING: condition true for the full "for" duration
    FIRING --> FIRING: condition still true<br/>(critical alerts get a reminder every 6 h)
    FIRING --> RESOLVED: condition false 2 times in a row
    RESOLVED --> OK
    note right of FIRING
        Message "firing" is sent
        (unless muted)
    end note
    note right of RESOLVED
        Message "resolved" with
        the duration is sent
    end note
```

| State | Meaning | Message |
| --- | --- | --- |
| **OK** | The condition is false. | None |
| **PENDING** | The condition is true, but not yet for the full duration. | None |
| **FIRING** | The condition was true for the full duration. | "Firing" at the start. For critical alerts, a reminder every 6 hours (you can change or turn off this interval). |
| **RESOLVED** | Not a stored state: the step from FIRING back to OK, when the condition was false 2 times in a row. | "Resolved", with the duration. You can turn off these messages (this applies to all channels). |

Obsy evaluates the rules every 15 seconds.

Other details:

- Missing data never changes the state. A PENDING alert starts its `for` duration again after a gap of more than 2 minutes in the data, or after Obsy restarts.
- The "notify when resolved" setting and the reminder interval are on the Telegram settings, but they apply to all channels: Telegram, webhook and server log.

## 5. Mutes

A mute stops the notifications. It does not stop the evaluation.
Obsy still records the alert events, and the dashboard still shows them.

| Mute scope | Effect |
| --- | --- |
| One rule | No notifications for this rule, for all targets |
| One service | No notifications for any rule on this service |
| `host` | No notifications for the host rules |
| One rule on one service | No notifications for this pair only |

| Mute duration | Effect |
| --- | --- |
| 1 h, 8 h, 24 h | The mute ends at that time. |
| Until resolved | The mute covers only alerts that already started. It ends when they resolve. A new alert later is not muted. |

If an alert started during a mute and is still firing when the mute ends, Obsy sends its "firing" message then.

## 6. Quiet hours

Quiet hours are a daily time window, for example 23:00 to 07:00.

- During quiet hours, Telegram holds `warning` and `info` messages.
- `critical` messages go out immediately.
- At the end of the window, Obsy sends one summary: the held alerts and the alerts that resolved during the window.
- Quiet hours apply to Telegram only. The webhook receives all messages immediately.
- A test notification (Settings page) ignores quiet hours.

## 7. Delivery and retries

A network problem that stops the services can also stop Telegram.
For this reason, Obsy retries a failed delivery for about one hour: after 5 s, 30 s, 2 min, 5 min, 10 min, 15 min and 30 min.
Obsy keeps the order of the messages: a "resolved" never arrives before its "firing".
If more than 200 messages wait for one channel, Obsy drops the oldest.

## 8. AI events

An AI agent can raise its own alert. Examples: "Disk is full in about 3 weeks", or "Memory of the worker grows every night".

- The alert goes through the same path as the other alerts: Telegram, webhook, history.
- It has a robot mark in Telegram and an "AI" badge in the UI.
- It never resolves automatically. The agent must resolve it.
- Mutes and the "notify when resolved" setting do not apply to AI events.
- The agent can send at most 10 new AI events per hour.
- The AI token cannot read data, change configuration, mute alerts or restart containers.

## 9. Where the alert settings are stored

All alert settings are in `alerts.json` in the config directory.
The Alerts page and the Settings page write this file for you.
You can also edit it by hand. The [configuration document](../technical/03-configuration.md#5-alertsjson) gives the full format.
