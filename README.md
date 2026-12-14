# Obsy

Obsy is a small, self-hosted monitoring tool for one VPS.
It watches the host, the Docker containers on it and the web services in these containers.
It shows the data on a dashboard, keeps a history in SQLite, and sends alerts to Telegram.

```mermaid
flowchart LR
    VPS["VPS host<br/>CPU, RAM, disk, network"] --> Obsy
    Docker["Docker containers<br/>state, CPU, memory, logs"] --> Obsy
    Checks["HTTP and TCP endpoints"] --> Obsy
    Obsy --> Dashboard["Dashboard<br/>(browser over Tailscale)"]
    Obsy --> Telegram["Telegram alerts"]
    Obsy --> Webhook["Webhook<br/>(optional, for AI triage)"]
```

## Features

- **Status page.** One look tells you if everything is OK: overall status, services, uptime (24 h, 7 d, 30 d), 90 daily uptime bars, recent incidents.
- **Services.** Group containers and HTTP/TCP checks into services. Add them from the UI (with Docker discovery) or in `services.json`.
- **Host metrics.** CPU, memory, disk, network, load and top processes, with history up to 90 days.
- **Logs.** Search `docker logs` by time, level, text or request id. Follow one container live. Request rate, error rate, p50/p95 and worker heartbeat come from the log lines.
- **Alerts.** 12 default rules that need no configuration, plus custom rules, overrides and mutes. Notifications go to Telegram (with quiet hours), a signed webhook and the server log. Acknowledge an alert with the ✅ Ack button in Telegram or on the Alerts page, and send test alerts of different kinds from the Alerts page.
- **Container restarts** from the UI (can be turned off).
- **AI hooks.** A read-only API token, a webhook, and an AI token that lets an agent raise its own alerts.
- **Small.** One Node.js process, no external database, no dependencies other than `next`, `react` and `react-dom`. Target memory use: under about 100 MB.

## Documentation

The full documentation is in [`docs/`](docs/README.md). It has two parts:

| Part | For | Start with |
| --- | --- | --- |
| [Business](docs/business/) | Owners and users: what Obsy does and why | [Product overview](docs/business/01-product-overview.md) |
| [Technical](docs/technical/) | Developers: how Obsy works inside | [Architecture](docs/technical/01-architecture.md) |

Other useful documents:

- [Deployment and operations](docs/technical/11-deployment-and-operations.md): install, environment variables, troubleshooting
- [Alerting in plain words](docs/business/04-alerting.md)
- [HTTP API reference](docs/technical/09-api-reference.md)
- [AI monitoring hooks](docs/ai-monitoring.md)
- [Glossary](docs/glossary.md)

## Requirements

- Node.js 22 or later (Obsy uses the built-in `node:sqlite`)
- Docker, with access to `/var/run/docker.sock`
- Tailscale, to reach the dashboard (recommended for production)

## Quick start (local development)

```bash
npm install
npm run dev
```

Open `http://localhost:3000`.
On the first start, Obsy creates its configuration in `~/.config/obsy` (change it with `OBSY_CONFIG_DIR`).
Add services on the **Services** page, or edit `~/.config/obsy/services.json`.

## Deploy on a VPS

1. Make the config folder and the secrets file:

   ```bash
   mkdir -p ~/.config/obsy && touch ~/.config/obsy/secrets.env && chmod 600 ~/.config/obsy/secrets.env
   ```

2. Put the secrets that you need in `secrets.env` (see [Secrets](#secrets)).
3. Find the group id of the Docker socket. If it is not `990`, export it as `DOCKER_GID`:

   ```bash
   export DOCKER_GID=$(stat -c %g /var/run/docker.sock)
   ```

4. Build and start Obsy:

   ```bash
   docker compose up -d --build
   ```

5. Expose it on your tailnet (one time):

   ```bash
   sudo tailscale serve --bg 3001
   ```

6. Open `https://<vps>.<tailnet>.ts.net`, go to **Settings**, and click **Send test notification**.

Compose binds Obsy to `127.0.0.1:3001` only, runs it as your user (`OBSY_UID:OBSY_GID`, default `1000:1000`) with a 192 MB memory limit, and mounts the host `/proc` and `/` read-only for host metrics.
See [Deployment and operations](docs/technical/11-deployment-and-operations.md) for all details.

## Configuration

All state is in one folder: `~/.config/obsy` on the host, mounted at `/config` in the container.

```text
~/.config/obsy/
├── services.json    # what to monitor (UI and hand edits)
├── alerts.json      # alert rules, channels, mutes (UI and hand edits)
├── secrets.env      # tokens (chmod 600, never shown in the UI)
├── obsy.db          # SQLite history, check results, alert events (managed by Obsy)
└── backups/         # the last 10 versions of each JSON file
```

- Obsy reloads `services.json` and `alerts.json` when they change. No restart is necessary.
- If a hand edit makes a file invalid, Obsy keeps the last valid version and shows the error (with the line number) on the Settings page.
- [`config/services.example.json`](config/services.example.json) is an example of `services.json`.
- The full format is in [Configuration](docs/technical/03-configuration.md).

### Secrets

`secrets.env` holds `KEY=value` lines. All entries are optional.

| Variable | Purpose |
| --- | --- |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | Telegram alerts and ack buttons. Obsy polls Telegram itself, so no public URL is needed. |
| `TELEGRAM_ALLOWED_USER_IDS` | Optional: comma-separated numeric Telegram user ids that may tap ack buttons |
| `OBSY_OWNER_LOGIN` | Only this Tailscale login can change Obsy |
| `OBSY_API_TOKEN` | Read-only API token for scripts and agents |
| `OBSY_AI_TOKEN` | Lets an agent raise and resolve AI events |
| `OBSY_WEBHOOK_SECRET` | Signs the webhook (HMAC-SHA256) |

After a change to `secrets.env`, recreate the container: `docker compose up -d`.

### Migration from v1

If `services.json` does not exist and a v1 `apps.json` is available (`OBSY_APPS_CONFIG_PATH`, default `/etc/obsy/apps.json` in the container), Obsy converts it one time.
After the migration, remove the `apps.json` mount and `OBSY_APPS_CONFIG_PATH` from `docker-compose.yml`.
See [v1 migration](docs/technical/03-configuration.md#4-v1-migration).

## Security

- **Keep Obsy private.** It can restart containers and change its configuration. It has no login of its own. Make it reachable only through Tailscale.
- **The Docker socket gives control over Docker.** The `:ro` mount flag does not limit the Docker API. Treat access to Obsy as access to Docker.
- **Tokens never write.** `OBSY_API_TOKEN` can only read, and `OBSY_AI_TOKEN` can only raise and resolve AI events. Changes need the browser and the `x-obsy-action` header.
- **Restrict changes to yourself** with `OBSY_OWNER_LOGIN`, if other people use your tailnet.
- **Turn off restarts** with `OBSY_DISABLE_RESTART=true`, if you do not need them.

See [Access and security](docs/business/05-access-and-security.md).

## Development

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start the development server |
| `npm test` | Run the Vitest tests |
| `npm run typecheck` | Type-check (run `npx next typegen` first on a fresh clone) |
| `npm run build` | Production build (standalone output) |

CI runs `next typegen`, the type check and the tests on every pull request and every push to `main`.

> **Note:** This project uses Next.js 16, which has breaking changes compared to older versions.
> Before you change code, read [`AGENTS.md`](AGENTS.md) and the guides in `node_modules/next/dist/docs/`.

See [Development and testing](docs/technical/12-development-and-testing.md) for the test layout, coding rules and how-to guides.
