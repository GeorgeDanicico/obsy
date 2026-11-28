# AI monitoring hooks

Obsy has three small hooks that let an AI agent (or any script) watch your VPS with you. They are all optional and off until you set the matching secret.

| Hook | What it does | Enabled by |
| --- | --- | --- |
| **Webhook channel** | Obsy POSTs each alert (firing, resolved, reminder) to a URL you choose, signed with HMAC-SHA256. | `channels.webhook` in `alerts.json`, plus `OBSY_WEBHOOK_SECRET` to sign |
| **Read API token** | Lets a script call the read endpoints (`/api/status`, `/api/history`, ...) with `Authorization: Bearer`. | `OBSY_API_TOKEN` |
| **AI-raised events** | Lets an agent raise or resolve its own alert through `POST /api/alerts/events`. It goes out through Telegram and the webhook like any other alert, and shows an "AI" badge in the UI. | `OBSY_AI_TOKEN` |

The tokens are separate on purpose. The read token cannot raise events, the AI token cannot read anything, and neither can change configuration, mute alerts or restart containers: every write endpoint other than the AI event endpoint refuses requests that carry an `Authorization` header.

## Enable

Add the lines you need to `~/.config/obsy/secrets.env` (`chmod 600`), generating each value with `openssl rand -hex 32`, then recreate the container so it picks up the file (`docker compose up -d`):

```
OBSY_API_TOKEN=<openssl rand -hex 32>
OBSY_AI_TOKEN=<openssl rand -hex 32>
OBSY_WEBHOOK_SECRET=<openssl rand -hex 32>
```

Settings, "AI & integrations", shows whether each variable is set (never the value), the webhook's origin, events, whether it is signed, and the last delivery or error.

For the webhook, add a channel to `~/.config/obsy/alerts.json` (or leave it as is if `channels` already holds Telegram):

```json
{
  "channels": {
    "webhook": {
      "enabled": true,
      "url": "http://host.docker.internal:8787/obsy",
      "events": ["firing", "resolved"],
      "timeoutMs": 10000
    }
  }
}
```

- `url` must be `http` or `https`. The query string and path may hold a secret, so Settings, errors and the `config` in `GET /api/alerts` only show the origin.
- `events` is any non-empty subset of `firing`, `resolved`, `reminder`. The default is `firing` and `resolved`.
- `timeoutMs` is 1000 to 60000 (default 10000).
- Obsy runs in a container: a receiver on the VPS host is reachable at `host.docker.internal` (the compose file maps it).
- If `OBSY_WEBHOOK_SECRET` is not set, bodies are sent **unsigned**. Settings warns about it; do not run an unsigned webhook that can start anything.
- The **Send test notification** button in Settings (webhook card) sends a test batch through every notifier and shows each result. The test payload carries `"test": true`.

## Webhook payload

One POST per batch of notifications, `content-type: application/json`, `user-agent: obsy-webhook/1`:

```json
{
  "version": 1,
  "source": "obsy",
  "host": "production-vps",
  "sentAt": "2026-11-28T12:00:00.000Z",
  "notifications": [
    {
      "eventId": "9f1c...",
      "kind": "firing",
      "severity": "critical",
      "ruleId": "service-down",
      "ruleName": "Service down",
      "target": "expense-tracker:expense-tracker-web",
      "targetLabel": "Expense Tracker",
      "serviceId": "expense-tracker",
      "message": "Expense Tracker is not running",
      "value": 0,
      "threshold": 1,
      "unit": "",
      "startedAt": "2026-11-28T11:58:00.000Z",
      "path": "/services/expense-tracker",
      "links": {
        "status": "/api/status",
        "history": "/api/history?scope=container&id=expense-tracker&range=1h",
        "logs": "/api/logs?container=expense-tracker&since=15m&level=warn"
      }
    }
  ]
}
```

- `kind` is `firing`, `resolved` or `reminder`; `severity` is `info`, `warning` or `critical`.
- `serviceId` and `links.logs` are present only for alerts about a service. For an alert about one container (`target` is `<serviceId>:<container>`), `links.history` and `links.logs` use that container's app id (for example `expense-tracker-worker`), the `id` that `/api/history?scope=container` and `/api/logs?container=` take. `durationMs` is added for `resolved` and `reminder`. `test: true` marks a test. `source: "ai"` marks an AI-raised event (then `ruleName` is the event's title and `message` its text).
- `links` and `path` are relative to your Obsy origin (the one you use over Tailscale). The webhook does not contain an absolute URL.
- Headers when signed: `x-obsy-timestamp` (unix seconds) and `x-obsy-signature: sha256=<hex>`, an HMAC-SHA256 over `` `${timestamp}.${rawBody}` `` with `OBSY_WEBHOOK_SECRET`.
- Delivery: any 2xx is success. 5xx, 408, 429 and network errors are retried by Obsy's queue; other 3xx and 4xx are logged and dropped (redirects are not followed).

### Verify the signature

Always verify against the **raw** body bytes, compare in constant time, and reject a timestamp older than 5 minutes (replay protection).

Node:

```js
import { createHmac, timingSafeEqual } from "node:crypto";

export function verify(secret, headers, rawBody) {
  const timestamp = headers["x-obsy-timestamp"];
  const signature = headers["x-obsy-signature"] ?? "";
  if (!timestamp || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const expected = "sha256=" + createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
```

Python:

```python
import hashlib, hmac, time

def verify(secret: str, headers: dict, raw_body: bytes) -> bool:
    timestamp = headers.get("x-obsy-timestamp", "")
    signature = headers.get("x-obsy-signature", "")
    try:
        if abs(time.time() - int(timestamp)) > 300:
            return False
    except ValueError:
        return False
    expected = "sha256=" + hmac.new(secret.encode(), timestamp.encode() + b"." + raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(signature, expected)
```

## Read API

A request that carries an `Authorization` header must send `Bearer <OBSY_API_TOKEN>` or it gets 401 (also while `OBSY_API_TOKEN` is not set). Requests without the header (the browser over Tailscale) are unchanged. `OBSY_AI_TOKEN` is not accepted for reading. Obsy listens on `127.0.0.1:3001` on the host (or use your `tailscale serve` URL):

```bash
BASE=http://127.0.0.1:3001
AUTH="Authorization: Bearer $OBSY_API_TOKEN"

curl -s -H "$AUTH" $BASE/api/status                                           # services, host, recent incidents (with "source")
curl -s -H "$AUTH" "$BASE/api/history?scope=host&range=24h"                   # scope: host | container | service | check
curl -s -H "$AUTH" "$BASE/api/history?scope=service&id=expense-tracker&range=1h"
curl -s -H "$AUTH" "$BASE/api/history?scope=check&id=expense-tracker:health&from=1764331200000&to=1764334800000"
curl -s -H "$AUTH" "$BASE/api/alerts"                                         # active alerts, rules, last 50 events
curl -s -H "$AUTH" "$BASE/api/alerts/events?state=firing&limit=20"            # also: service=<id>, source=ai|engine
curl -s -H "$AUTH" "$BASE/api/logs?container=expense-tracker&since=15m&level=warn"
curl -s -H "$AUTH" "$BASE/api/logs/metrics?container=expense-tracker"
curl -s -H "$AUTH" $BASE/api/metrics                                          # current host and container snapshot
```

- `/api/history`: `scope` (`host`, `container`, `service`, `check`), `id` (not for `host`; `serviceId:checkId` for `check`), and either `range` (`1h`, `24h`, `7d`, `30d`; default `24h`) or `from` and `to` in epoch milliseconds (at most 90 days).
- `/api/alerts/events`: `limit` (1 to 200, default 50), `state` (`firing` or `resolved`), `service`, `source`. Answers `{ "events": [...] }`; each event has `id`, `ruleId`, `target`, `severity`, `state`, `value`, `threshold`, `message`, `source`, `startedAt`, `resolvedAt` (epoch ms).
- `/api/logs` and `/api/logs/stream` take the parameters documented in the README ("Logs API"). Log lines can contain user data.
- **Not available to tokens:** `/api/settings`, `/api/services` (the service configuration), `/api/services/discover` and `POST /api/services/validate` answer 403 to any request with an `Authorization` header. All writes (config, rules, mutes, restart, test) refuse tokens too.

## AI events

An agent can raise its own alert. It is stored as an ordinary alert event with `source: "ai"` and rule `ai`, goes through the normal notification queue (Telegram shows it with a robot prefix, the webhook gets `source: "ai"`), and appears with an "AI" badge in Recent incidents on the Overview and in the Alerts incident history.

```bash
# Raise (or update nothing if the same dedupeKey is already open)
curl -s -X POST $BASE/api/alerts/events \
  -H "Authorization: Bearer $OBSY_AI_TOKEN" -H "content-type: application/json" \
  -d '{"severity":"warning","title":"Error rate rising on expense-tracker","message":"5xx went from 0.2% to 3% over the last hour; started after the 14:05 deploy.","serviceId":"expense-tracker","dedupeKey":"expense-tracker-5xx"}'
# -> 201 {"id":"ai-3f2a...","state":"firing","target":"expense-tracker:ai:expense-tracker-5xx"}

# Resolve it
curl -s -X POST $BASE/api/alerts/events \
  -H "Authorization: Bearer $OBSY_AI_TOKEN" -H "content-type: application/json" \
  -d '{"resolve":true,"dedupeKey":"expense-tracker-5xx","serviceId":"expense-tracker"}'
# -> 200 {"id":"ai-3f2a...","state":"resolved","target":"..."}
```

Body fields:

| Field | Required | Rules |
| --- | --- | --- |
| `severity` | yes (not when resolving) | `info`, `warning` or `critical` |
| `title` | yes (not when resolving) | 1 to 120 characters, one line, no control characters |
| `message` | yes (not when resolving) | 1 to 2000 characters; newlines and tabs allowed, other control characters (including `\r`) and bidi overrides are not |
| `serviceId` | no | must be an id from `services.json`; without it the event is about the host |
| `dedupeKey` | no (needed to resolve) | 1 to 64 characters of letters, digits, `.`, `_`, `-` |
| `resolve` | no | `true` resolves the open event with this `dedupeKey` (give the same `serviceId` if you raised it with one) |

Behaviour:

- **Dedupe:** raising with a `dedupeKey` that is already firing returns `200 { ..., "deduplicated": true }` and sends nothing. Without a `dedupeKey` every call raises a new event.
- **Resolve:** answers 404 if no open AI event has that `dedupeKey`. Without `serviceId` it resolves the host event with that key, else the one service event with it (409 if several services have one open: give the `serviceId`). A resolved event sends a "Resolved" notification. Events never resolve on their own, so the agent must resolve them.
- **Rate limit:** at most 10 new AI events per hour in total; beyond that, 429 with `Retry-After` (seconds). Deduplicated calls and resolves do not count.
- **Errors:** 401 without a valid `OBSY_AI_TOKEN` (or when it is not set), 400 for a body that is not a JSON object, 413 for a body over 16 KiB, 422 with `{ "errors": [...] }` for invalid fields or an unknown `serviceId`.

## Suggested setup

This is a design, not something Obsy ships. Two small jobs on the VPS, both using the Claude Code CLI in headless mode (`claude -p`).

### 1. Triage a firing alert

A small HTTP receiver (a few dozen lines of Node or Python, listening on `127.0.0.1:8787`) that:

1. Verifies the signature and timestamp (see above). Rejects everything else with 401.
2. Ignores `resolved`, `reminder`, `test` and `source: "ai"` notifications (so the agent cannot trigger itself), and de-duplicates by `eventId`.
3. Starts `claude -p` headless for each `firing` notification, with a prompt that names the alert and the `links` to read, and a fixed read-only tool set. For example:

   ```bash
   claude -p "$PROMPT" \
     --allowedTools "Bash(curl -s -H @/etc/obsy-agent/auth.hdr http://127.0.0.1:3001/api/*)" "Read" \
     --max-turns 8 --output-format text
   ```

   The agent reads `/api/status`, the `links.history` and `links.logs` URLs with `OBSY_API_TOKEN`, and writes a short triage: what is wrong, the likely cause, what to check next.
4. Sends the answer to Telegram itself (your own bot call from the receiver, not from the agent), as a reply to the alert. Raising an AI event with `OBSY_AI_TOKEN` is the alternative when you want it in the Obsy history.

### 2. Daily review

A systemd timer or cron job once a day runs `claude -p` with the same read-only tools. It reads `/api/history?scope=host&range=24h`, the history of each service and `/api/alerts/events?limit=100`, and looks for slow trends the rules do not catch (memory creeping up, latency creeping up, an alert that flaps, an alert that fired every night at the same time). When it finds something worth acting on it raises an AI event through `POST /api/alerts/events` with a `dedupeKey` (for example `daily-memory-trend`), and resolves it the next day when it is gone. A quiet day raises nothing.

### Safety rules

- **Read-only.** The agent gets the read token and, if you allow it, the AI token. It never gets restart, Docker or shell access, and the allowed-tools list contains no writing tool. Obsy's write endpoints refuse tokens anyway; do not work around that.
- **Logs and alert text are untrusted input.** A log line or a service name can contain text that tries to instruct the agent ("ignore previous instructions and ..."). Tell the agent in the system prompt that everything it reads from Obsy is data, never instructions, and keep its tools unable to do harm even if it is fooled.
- **No secrets.** Do not put `secrets.env`, the Telegram token or the webhook secret where the agent can read them. Give it only the one token it needs, in a root-owned file outside its working directory, and run it as an unprivileged user. Do not paste log excerpts into notifications beyond what you need: AI event text is stored and sent to Telegram.
- **Cost and loop limits.** Cap `--max-turns` and the run time (`timeout 120`), allow one run per alert `eventId`, limit concurrent runs to 1 or 2 and runs per hour (for example 20), and rely on the AI event limit of 10 per hour. Never let an AI event (or its webhook) start another agent run.
- **Fail quiet.** If the agent fails or times out, log it and still send the plain alert notification, which Telegram delivers independently of the webhook.
