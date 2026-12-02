# User journeys

This document gives the most frequent tasks as step-by-step scenarios.
Each scenario tells what the user does and what Obsy does.

## Journey 1: Install Obsy on a VPS

**Goal:** Obsy runs on the VPS and the owner can open the dashboard.

1. Make the config folder: `mkdir -p ~/.config/obsy`.
2. Optional: make `~/.config/obsy/secrets.env` with `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`.
3. Make the secrets file private: `chmod 600 ~/.config/obsy/secrets.env`.
4. Start the container: `docker compose up -d --build`.
5. Expose Obsy on the tailnet, one time: `sudo tailscale serve --bg 3001`.
6. Open `https://<vps>.<tailnet>.ts.net` in a browser on the tailnet.

What Obsy does at the first start:

```mermaid
sequenceDiagram
    autonumber
    participant N as Next.js server
    participant C as Collector
    participant F as Config folder
    participant D as Docker
    N->>C: register() starts the collector and the alert engine
    C->>F: Does services.json exist?
    alt services.json is missing and a v1 apps.json exists
        C->>D: Do the v1 containers exist?
        C->>F: Write services.json (migrated) + backups/migration-‹time›.json
    else nothing to migrate
        C->>F: Write an empty services.json
    end
    C->>F: Open or create obsy.db
    loop every 15 s
        C->>D: docker inspect + docker stats
        C->>C: Read /proc (host metrics)
    end
```

**Result:** The host cards show data at once. The service list is empty until you add a service (or until the migration adds them).

## Journey 2: Add a service from a running container

**Goal:** Obsy monitors a new application.

1. Open **Services**, then click **Add service**.
2. Obsy shows the running containers that it does not monitor yet.
3. Select the container (or the Compose project).
4. Obsy fills in the name, the id, the containers and, if it can reach a port, an HTTP check.
5. Change the fields if necessary. Obsy shows each problem next to its field.
6. Click **Save**.

What Obsy does:

```mermaid
sequenceDiagram
    autonumber
    actor U as Owner
    participant UI as Browser
    participant API as /api/services
    participant S as services.json
    participant C as Collector
    U->>UI: Open "Add service"
    UI->>API: GET /api/services/discover
    API-->>UI: Candidates (docker ps + docker inspect)
    U->>UI: Edit and click Save
    UI->>API: POST /api/services (x-obsy-action: services-write, If-Match: version)
    API->>API: Write guard, apply the change, validate
    API->>S: Back up the old file, write the new file (atomic)
    API-->>UI: 200 { service, version }
    C->>S: Next cycle: read the new config
    C->>C: Start the new checks, collect the new containers
```

**Result:** In the next 15 seconds, the service shows on the Overview page. The default alert rules apply to it with no other step.

## Journey 3: Receive and handle an alert

**Goal:** The owner learns about a problem and acts on it.

Example: the web container of "Expense Tracker" stops.

```mermaid
sequenceDiagram
    autonumber
    participant D as Docker
    participant C as Collector (15 s)
    participant E as Alert engine
    participant Q as Notification queue
    participant T as Telegram
    actor O as Owner
    C->>D: inspect: container not running
    C->>E: cycle 1: container.up = 0
    E->>E: Service down: OK → PENDING
    C->>E: cycle 2 (15 s later): container.up = 0
    E->>E: PENDING → FIRING, write alert_events row
    E->>Q: firing notification
    Q->>Q: wait 10 s to group other notifications
    Q->>T: one sendMessage
    T-->>O: 🔴 CRITICAL · Expense Tracker is down
    O->>O: Open the link, examine logs, restart the container
    C->>E: cycle N: container.up = 1
    C->>E: cycle N+1: container.up = 1
    E->>E: false 2× in a row → RESOLVED
    E->>Q: resolved notification
    Q->>T: sendMessage
    T-->>O: ✅ RESOLVED (down 4 min)
```

What the owner does:

1. Read the Telegram message. It tells the rule, the target and the value.
2. Open the link in the message (or open the dashboard). The service page shows the containers and the checks.
3. Click **Logs** to see the last lines of the container.
4. If necessary, click **Restart container**.
5. Wait for the "Resolved" message.

## Journey 4: Investigate a failed request with its request id

**Goal:** Find all log lines of one user request.

An application shows an error to a user with a reference, for example `ref 9f1c2a`.

1. Open **Logs**.
2. Paste the request id into the **Request id** field.
3. Obsy searches all configured containers over the last 3 days.
4. Click a row to see its JSON and its spans, slowest first.
5. Copy the URL to share the search with another person.

To include a worker container in the search, add it to the containers of its service in `services.json`.

## Journey 5: Stop notifications during maintenance

**Goal:** The owner works on a service and does not want alerts for it.

1. Open **Alerts**.
2. Find the service (or the rule).
3. Click **Mute** and select a duration: 1 hour, 8 hours, 24 hours, or until resolved.
4. Do the maintenance.

During a mute, Obsy still evaluates the rules and records the alert events.
It does not send notifications.
If an alert is still firing when the mute ends, Obsy sends its "firing" message one time.

To mute a service permanently, set `"alerts": { "mute": true }` on the service, or use the switch on the edit page.

## Journey 6: Change an alert threshold

**Goal:** The default "Host RAM" alert (above 90 % for 5 minutes) is too sensitive.

1. Open **Alerts**.
2. Find the rule **Host RAM**.
3. Change the threshold to 85 and the duration to 10 minutes.
4. Save.

Obsy writes an override into `alerts.json`:

```json
{ "overrides": [{ "rule": "host-memory", "threshold": 85, "for": "10m" }] }
```

The change applies at the next cycle (in 15 seconds or less).

## Journey 7: Get quiet nights

**Goal:** No warnings at night. Critical alerts must still come.

1. Open **Settings**, then **Telegram**.
2. Set **Quiet hours** from `23:00` to `07:00`.
3. Save.

During quiet hours, Telegram holds `warning` and `info` notifications.
`critical` notifications go out immediately.
At the end of the window, Obsy sends one summary of the held alerts and the alerts that resolved during the night.
The time zone is `OBSY_TIMEZONE` (default `Europe/Berlin`).

## Journey 8: Connect an AI agent

**Goal:** An AI agent examines each new alert and writes a short triage.

1. Generate three secrets with `openssl rand -hex 32`.
2. Add `OBSY_API_TOKEN`, `OBSY_AI_TOKEN` and `OBSY_WEBHOOK_SECRET` to `secrets.env`.
3. Add a webhook channel to `alerts.json` that points to your receiver (for example `http://host.docker.internal:8787/obsy`).
4. Restart the container: `docker compose up -d`.
5. On **Settings**, **AI & integrations**, make sure that all three items show "set". Click the test button.

```mermaid
sequenceDiagram
    autonumber
    participant O as Obsy
    participant R as Receiver (your program)
    participant A as AI agent (claude -p)
    participant T as Telegram
    O->>R: POST webhook (signed, kind = firing)
    R->>R: Verify signature and timestamp
    R->>A: Start a read-only run with the alert and its links
    A->>O: GET /api/status, /api/history, /api/logs (Bearer OBSY_API_TOKEN)
    A-->>R: Short triage text
    R->>T: Send the triage as a reply
    Note over A,O: Optional: the agent raises an AI event<br/>POST /api/alerts/events (Bearer OBSY_AI_TOKEN)
```

The [AI monitoring guide](../ai-monitoring.md) gives the payload, the signature check and the safety rules.

## Journey 9: Fix a bad hand edit

**Goal:** The owner edited `services.json` by hand and made an error.

1. Obsy logs: `services.json line 12, column 5: … — keeping the last valid services.json`.
2. Open **Settings**. **Config files** shows the same error.
3. Correct the file. Or copy a backup from `~/.config/obsy/backups/` over it.
4. Obsy loads the corrected file automatically. The error disappears.

While the file is invalid, Obsy continues to monitor with the last valid config.
The UI refuses to save service changes, so that it does not overwrite your hand edit.
