# Deployment and operations

This document tells how Obsy is built, deployed and operated, and how to find the cause of a problem.

Source files: `Dockerfile`, `docker-compose.yml`, `.github/workflows/*`, `next.config.ts`.

## 1. Deployment view

```mermaid
flowchart TB
    subgraph GH["GitHub"]
        Repo["obsy repository"]
        CI["CI workflow<br/>typegen · typecheck · tests"]
        NV["Notify VPS workflow"]
        VA["vps-apps repository<br/>(central deployment)"]
    end
    subgraph VPS["VPS"]
        TS["tailscaled + tailscale serve<br/>https://‹vps›.‹tailnet›.ts.net → 127.0.0.1:3001"]
        subgraph Docker
            O["obsy container<br/>uid 1000, group docker<br/>mem_limit 192m"]
            A1["monitored containers"]
        end
        CFG["~/.config/obsy"]
    end
    Repo -->|push / PR| CI
    Repo -->|push to main| NV -->|repository_dispatch 'upstream-changed'| VA
    VA -->|deploy| O
    TS --> O
    O --- CFG
    O ---|docker.sock| A1
```

## 2. The Docker image

The `Dockerfile` has three stages:

| Stage | Base | Work |
| --- | --- | --- |
| `deps` | `node:22-alpine` | `npm ci --ignore-scripts` |
| `builder` | `node:22-alpine` | Copy the source, `npm run build` (Next.js `output: "standalone"`) |
| `runner` | `node:22-alpine` | Install `docker-cli`. Copy `.next/standalone` and `.next/static`. Make the files world-readable and `.next/cache` writable by any user. `USER nextjs`. `CMD node server.js`. |

The image contains no configuration. All state is in the mounted config directory.
Compose overrides the user with the host user (`OBSY_UID`), so the app files must be readable by any user.

## 3. Docker Compose

```yaml
services:
  obsy:
    build: .
    restart: unless-stopped
    user: "${OBSY_UID:-1000}:${OBSY_GID:-1000}"     # owner of ~/.config/obsy
    ports: ["127.0.0.1:3001:3000"]                   # localhost only
    group_add: ["${DOCKER_GID:-990}"]                # access to docker.sock
    mem_limit: 192m
    env_file:
      - path: ${OBSY_CONFIG_DIR_HOST:-${HOME}/.config/obsy}/secrets.env
        required: false
    environment:
      OBSY_CONFIG_DIR: /config
      OBSY_APPS_CONFIG_PATH: /etc/obsy/apps.json     # legacy migration only
      OBSY_PROC_PATH: /host/proc
      OBSY_DISK_PATH: /hostfs
      OBSY_HOSTNAME: production-vps
      NODE_OPTIONS: --disable-warning=ExperimentalWarning
    extra_hosts: ["host.docker.internal:host-gateway"]
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
      - /proc:/host/proc:ro
      - /:/hostfs:ro
      - ${OBSY_CONFIG_DIR_HOST:-${HOME}/.config/obsy}:/config
      - ${OBSY_APPS_CONFIG_FILE:-./config/apps.json}:/etc/obsy/apps.json:ro   # legacy
```

| Item | Reason |
| --- | --- |
| `user` | Files in `~/.config/obsy` stay owned by the host user. No sudo. |
| `group_add` | The non-root user can use the Docker socket. Set `DOCKER_GID` to the group id of `/var/run/docker.sock` on the host (`stat -c %g /var/run/docker.sock`). |
| `ports` on `127.0.0.1` | Not reachable from the network. Tailscale exposes it. |
| `mem_limit: 192m` | Hard limit. Obsy targets less than about 100 MB. |
| `/proc` and `/` read-only | Host metrics are host values, not container values. |
| `host.docker.internal` | Reach services published on the host. |
| `NODE_OPTIONS` | `node:sqlite` prints an experimental warning at each start. This hides that warning only. |

The legacy `apps.json` mount is for the one-time migration. After the migration, remove it and `OBSY_APPS_CONFIG_PATH`.

## 4. Environment variables

| Variable | Where | Default | Purpose |
| --- | --- | --- | --- |
| `OBSY_CONFIG_DIR` | compose (`/config`) | `~/.config/obsy` (code default) | Config directory inside the process |
| `OBSY_CONFIG_DIR_HOST` | compose (host shell) | `~/.config/obsy` | Host path mounted at `/config` |
| `OBSY_UID`, `OBSY_GID` | compose (host shell) | `1000` | Container user |
| `DOCKER_GID` | compose (host shell) | `990` | Group of the Docker socket |
| `OBSY_HOSTNAME` | compose | `os.hostname()` | Name shown in the UI and in alerts |
| `OBSY_PROC_PATH` | compose | `/proc` | Root of the host `/proc` |
| `OBSY_DISK_PATH` | compose | `/` | Path whose file system is measured |
| `OBSY_CONTAINER_NAME` | optional | — | Obsy's own container name (helps discovery find its networks) |
| `HOSTNAME` | set by Docker | the container id | Used to find Obsy's own container when `OBSY_CONTAINER_NAME` is not set |
| `OBSY_DISABLE_RESTART` | optional | — | `true` turns off container restarts |
| `OBSY_OWNER_LOGIN` | `secrets.env` | — | Only this Tailscale login can change Obsy |
| `OBSY_PUBLIC_URL` | optional | — | Base URL for links in Telegram messages, e.g. `https://vps.tailnet.ts.net` |
| `OBSY_TIMEZONE` | optional | `Europe/Berlin` | Time zone for Telegram times and quiet hours |
| `TELEGRAM_BOT_TOKEN` | `secrets.env` | — | Telegram bot |
| `TELEGRAM_CHAT_ID` | `secrets.env` | — | Telegram chat. Obsy accepts ack button taps only from this chat. |
| `TELEGRAM_ALLOWED_USER_IDS` | `secrets.env` | — | Comma-separated numeric Telegram user ids (not usernames) that may tap ack buttons. Unset or blank: anyone in the chat. Set with no valid id: nobody. |
| `OBSY_TELEGRAM_API_BASE` | optional | `https://api.telegram.org` | Telegram API base (tests, proxies) |
| `OBSY_API_TOKEN` | `secrets.env` | — | Read token |
| `OBSY_AI_TOKEN` | `secrets.env` | — | AI events token |
| `OBSY_WEBHOOK_SECRET` | `secrets.env` | — | Webhook HMAC secret |
| `OBSY_APPS_CONFIG` | legacy | — | v1 apps as JSON text (migration only) |
| `OBSY_APPS_CONFIG_PATH` | legacy | `/etc/obsy/apps.json` | v1 apps file (migration only) |
| `OBSY_APPS_CONFIG_FILE` | compose (host shell), legacy | `./config/apps.json` | Host file mounted as the v1 apps file |

Obsy reads the environment at start. After a change to `secrets.env`, recreate the container: `docker compose up -d`.

### 4.1 Telegram bot and the updates poller

Obsy uses one bot for the alerts and for the ack buttons. The ack buttons need the updates poller:

- **No public URL needed.** Obsy long-polls the Bot API `getUpdates` with the bot token, over an outgoing HTTPS connection to `api.telegram.org`. You do not need a webhook, a reverse proxy or an open port for this.
- **Use the token in one poller only.** Each update is handed to whichever poller asks first. Do not run another program that calls `getUpdates` with the same token, and do not set a webhook for the bot. Otherwise Obsy logs `409 Conflict` and the ack buttons stop working. To check and fix:

  ```bash
  curl -s "https://api.telegram.org/bot<TOKEN>/getWebhookInfo"   # a non-empty "url" means a webhook is set
  curl -s "https://api.telegram.org/bot<TOKEN>/deleteWebhook"     # removes the webhook
  ```

  If another program polls the bot, stop it, or give it its own bot.
- **Who may ack.** Taps are accepted only from `TELEGRAM_CHAT_ID`. With `TELEGRAM_ALLOWED_USER_IDS` set, only those numeric user ids may ack. Use the numeric id, not the `@username`. Example: `TELEGRAM_ALLOWED_USER_IDS=123456789,987654321`.
- **After a restart.** A tap on a message older than 10 minutes, received right after start, is answered "Expired, tap again". Tap the button of a newer message, or use the **Acknowledge** button on the Alerts page.
- **Status.** Settings → Telegram shows the `updates` part: whether polling runs and the last error.
- **Bad token.** A `401` from Telegram stops polling until Obsy restarts, and the ack buttons stop working. Fix `TELEGRAM_BOT_TOKEN` in `secrets.env`, then run `docker compose up -d`.

## 5. Install procedure

1. Make the config folder: `mkdir -p ~/.config/obsy`.
2. Make `~/.config/obsy/secrets.env` with the secrets that you need.
3. Set its permissions: `chmod 600 ~/.config/obsy/secrets.env`.
4. Find the Docker group id: `stat -c %g /var/run/docker.sock`. If it is not 990, export `DOCKER_GID`.
5. Start Obsy: `docker compose up -d --build`.
6. Expose it on the tailnet, one time: `sudo tailscale serve --bg 3001`.
7. Open `https://<vps>.<tailnet>.ts.net`.
8. Open **Settings** and make sure that the config files, the database and Telegram show no error.
9. Click **Send test notification**.

## 6. Continuous integration

`.github/workflows/ci.yml` runs on each pull request, each push to `main`, and on a manual start (`workflow_dispatch`):

1. `npm ci`
2. `npx next typegen` (route types are generated, not committed)
3. `npm run typecheck`
4. `npm test`

Node 22, the same major version as the Docker image. Timeout 10 minutes. Runs on older commits of a branch are cancelled (not on `main`).

`.github/workflows/notify-vps.yml` runs on each push to `main`. It sends a `repository_dispatch` event `upstream-changed` to the `vps-apps` repository, which deploys the VPS. Without the secret `VPS_DISPATCH_TOKEN`, it only writes a warning; `vps-apps` then picks up the commit at its next scheduled sync.

## 7. Backup and restore

All state is in the config directory. Back it up like any other data.

| File | Back up? | Notes |
| --- | --- | --- |
| `services.json`, `alerts.json` | Yes | Small. Obsy also keeps 10 versions in `backups/`. |
| `secrets.env` | Yes, securely | Contains tokens. |
| `obsy.db` | Yes | History, alert events, acknowledgements and the Telegram message links. For a consistent copy while Obsy runs, use SQLite's `.backup` (below). Or stop the container, and copy `obsy.db`, `obsy.db-wal` and `obsy.db-shm` together. |
| `backups/` | Optional | |

`obsy.db` lives in the config folder, which is a bind mount. A redeploy (`docker compose up -d --build`) recreates the container, but the file stays. Only the image changes.

Back up the database with SQLite's backup command. It needs the `sqlite3` program on the host (the Obsy image does not contain it):

```bash
mkdir -p ~/backups
cd ~/.config/obsy
sqlite3 obsy.db ".backup '$HOME/backups/obsy-$(date +%F).db'"
```

Back it up before you upgrade Obsy. The first start with this version migrates `obsy.db` to schema version 3 (`PRAGMA user_version = 3`), which adds the acknowledgement and test-alert columns and the `telegram_messages` and `telegram_message_texts` tables. Messages sent before the upgrade have no saved text: an ack after a restart only removes their buttons.

To restore a JSON file, copy a backup over it. Obsy loads it automatically.

## 8. Troubleshooting

Start on the **Settings** page. It shows the state of each part. Then read the container log: `docker logs obsy`. All Obsy log lines start with `[obsy]`.

| Symptom | Probable cause | Action |
| --- | --- | --- |
| All containers show "unknown", alert "Docker unreachable" | The socket is not mounted, or the user is not in the Docker group | Check the socket mount. Set `DOCKER_GID` to the socket group. |
| Host values look like the container's values | `/proc` or `/` not mounted, or `OBSY_PROC_PATH`/`OBSY_DISK_PATH` not set | Check the two read-only mounts and the variables. |
| "could not open obsy.db" in the log; no history | The config folder is not writable by the container user | `chown` the folder to `OBSY_UID:OBSY_GID`. Obsy retries every 5 minutes. |
| "services.json line N…: keeping the last valid services.json" | Invalid hand edit | Correct the file or restore a backup. |
| Service edits answer 409 `invalid_file` | `services.json` on disk is invalid | Correct the file first. |
| An HTTP check always fails with `ECONNREFUSED` | The URL is not reachable from inside the Obsy container (port bound to `127.0.0.1` on the host) | Put Obsy on the application's Docker network and use `http://<container>:<port>`. See [network reachability](08-service-management.md#4-network-reachability-docker-networkts). |
| No Telegram messages | Token or chat id not set; Telegram disabled; quiet hours | Settings → Telegram shows "configured", the bot name and the last error. Use the test button. |
| Telegram error "chat not found" | Wrong `TELEGRAM_CHAT_ID`, or the bot was never started in the chat | Send `/start` to the bot, then check the chat id. |
| Ack buttons do nothing; log shows `409 Conflict` | A webhook is set for the bot, or another process polls it | Delete the webhook, or stop the other poller. See [section 4.1](#41-telegram-bot-and-the-updates-poller). |
| Ack buttons do nothing; log shows `401` | The bot token is refused. Polling has stopped until restart | Fix `TELEGRAM_BOT_TOKEN` in `secrets.env`, then `docker compose up -d`. |
| Ack answers "Not allowed" | The tap came from another chat, or the user is not in `TELEGRAM_ALLOWED_USER_IDS` | Check `TELEGRAM_CHAT_ID` and the numeric ids. Then `docker compose up -d`. |
| Ack answers "Expired, tap again" | The message is older than 10 minutes, and Obsy has just started | Tap the button of a new message, or use **Acknowledge** on the Alerts page. |
| No request metrics for a service | The app does not write JSON `request` lines, or `logs.requestMetrics` is `false` | See [log metrics](07-logs.md#51-what-the-application-must-log). |
| "No tick in 15 min" for a worker | The worker is stuck, or it does not write `tick` lines | Read the worker log on the Logs page. |
| Logs answer 429 | More than 2 reads (plus 8 waiting, each for at most 15 s) or more than 3 live tails at the same time | Wait, or close live tails in other tabs. |
| Write actions answer 403 "Only the owner's Tailscale login…" | `OBSY_OWNER_LOGIN` is set and the request did not come through `tailscale serve` as that login | Open Obsy through the tailnet URL as the owner. |
| Write actions answer 400 "Missing x-obsy-action" | A script calls a write endpoint without the header | Add the header. Note: tokens can never write. |
| Container restarts answer 403 "disabled" | `OBSY_DISABLE_RESTART=true` | Remove the variable if restarts are wanted. |
| Memory use grows | Many live tails or large log reads | Check Settings → Obsy process. The limits cap this; report it if RSS stays above 150 MB. |

## 9. Resource budget

| Resource | Target |
| --- | --- |
| Memory | Under about 100 MB RSS; hard limit 192 MB |
| Database | Under about 20 MB (7 days at 1 minute + 90 days hourly) |
| Docker calls | Per 15 s: one `inspect`, one `stats`. Per 60 s: one `docker logs --since 15m` per app with log metrics (shared with the UI through a 30 s cache). |
| Checks | At most 4 at the same time; TLS certificate read at most every 6 hours per host |
