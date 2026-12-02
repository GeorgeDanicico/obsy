# Access and security

This document tells who can see Obsy, who can change it, and which risks exist.
For the code of the guards, read [technical: API reference](../technical/09-api-reference.md#2-access-guards).

## 1. Why access is important

Obsy has strong powers on the VPS:

- It can read the Docker socket. Access to the Docker socket is the same as full control of Docker.
- It can restart containers.
- It shows log lines. Log lines can contain user data (for example user ids).
- It can change its own configuration.

For these reasons, Obsy must never be public on the Internet.

## 2. The protection layers

```mermaid
flowchart TB
    Internet((Internet)) -. blocked .-> P
    subgraph VPS
        P["Port 3001 bound to 127.0.0.1 only"]
        TS["tailscale serve<br/>adds Tailscale-User-Login header"]
        O["Obsy (Next.js)"]
        G1{"Read guard"}
        G2{"Write guard"}
        TS --> P --> O
        O --> G1
        O --> G2
    end
    User["Owner's browser<br/>(on the tailnet)"] --> TS
    Script["Script / AI agent<br/>with a bearer token"] --> TS
```

| Layer | What it does |
| --- | --- |
| **Network** | Obsy listens on `127.0.0.1:3001` on the host. Only programs on the VPS can connect directly. |
| **Tailscale** | `tailscale serve` makes Obsy available to the tailnet only, with HTTPS. It adds the header `Tailscale-User-Login` with the login of the person. |
| **Read guard** | A request without an `Authorization` header passes (it is a browser on the tailnet). A request with one must carry the correct read token. |
| **Write guard** | Every change needs a special header `x-obsy-action`. Tokens can never make changes. Optionally, only the owner's Tailscale login can make changes. |

## 3. Who can do what

| Action | Browser on the tailnet (no owner login set) | Browser, with `OBSY_OWNER_LOGIN` set | Read token (`OBSY_API_TOKEN`) | AI token (`OBSY_AI_TOKEN`) |
| --- | --- | --- | --- | --- |
| See status, history, alerts, logs, metrics | Yes | Yes | Yes | No |
| See settings, service config, discovery | Yes | Yes | No | No |
| Add, edit or remove services | Yes | Owner only | No | No |
| Change alert rules, overrides, mutes | Yes | Owner only | No | No |
| Change Telegram settings | Yes | Owner only | No | No |
| Restart a container | Yes (unless disabled) | Owner only (unless disabled) | No | No |
| Send a test notification | Yes | Owner only | No | No |
| Raise or resolve an AI event | No | No | No | Yes |

## 4. Secrets

All secrets are in one file: `~/.config/obsy/secrets.env`.

| Secret | Purpose |
| --- | --- |
| `TELEGRAM_BOT_TOKEN` | Sends Telegram messages |
| `TELEGRAM_CHAT_ID` | The chat that receives the messages |
| `OBSY_API_TOKEN` | Read access for scripts |
| `OBSY_AI_TOKEN` | Lets an AI agent raise events |
| `OBSY_WEBHOOK_SECRET` | Signs the webhook body (HMAC-SHA256). Without it, Obsy sends the webhook unsigned. |
| `OBSY_OWNER_LOGIN` | Restricts changes to one Tailscale login (not secret, but kept in the same file) |

Rules for secrets:

- Make the file readable only by you: `chmod 600 ~/.config/obsy/secrets.env`.
- Obsy never shows a secret value in the UI or in an API answer. The Settings page shows only "set" or "not set".
- The Telegram token is used only in the Telegram notifier. It never goes into an error message.
- A webhook URL can contain a secret in its path or query. Obsy shows only its origin (scheme, host, port).
- Generate tokens with `openssl rand -hex 32`.
- Restart the container after you change the file: `docker compose up -d`.

## 5. Protection against attacks

| Risk | Protection |
| --- | --- |
| Another web site makes the browser send a change (CSRF) | Each change needs the custom header `x-obsy-action`. A browser cannot send a custom header to another site without a CORS preflight, and Obsy does not allow it. |
| A stolen read token | It can only read. It cannot change, restart or raise alerts. |
| A stolen AI token | It can only raise or resolve AI events, at most 10 new events per hour. It cannot read. |
| Restart of an arbitrary container | The restart endpoint accepts only an app id from `services.json`. It never accepts a raw container name. |
| Command injection through Docker | Obsy runs Docker without a shell, with fixed arguments. The logs code refuses any command other than `docker logs <valid name>`. |
| Fake webhook calls to the receiver | The receiver checks the HMAC signature and rejects timestamps older than 5 minutes. |
| Prompt injection into an AI agent | Log lines and alert text are data. The [AI guide](../ai-monitoring.md#safety-rules) tells you to give the agent read-only tools only. |
| A timing attack on tokens | Obsy compares tokens in constant time. |

## 6. Remaining risks

- Any person on the tailnet can see the dashboard and the logs. Share the tailnet only with trusted persons.
- Without `OBSY_OWNER_LOGIN`, any person on the tailnet can change Obsy and restart containers.
- A process on the VPS itself can connect to `127.0.0.1:3001` and can set the `Tailscale-User-Login` header.
- The Docker socket is mounted with `:ro`, but this flag does not limit the Docker API. Obsy has full Docker control.

To reduce the risk of restarts, set `OBSY_DISABLE_RESTART=true`.
