# Obsy

Obsy is a small Next.js dashboard for VPS resources and Docker workloads. It polls the server-side `/api/metrics` endpoint every five seconds and keeps the browser payload to one current snapshot.

## Run locally

```bash
npm install
npm run dev
```

Open `http://localhost:3000`.
To load the repository's legacy example configuration, run `OBSY_APPS_CONFIG_PATH=./config/apps.json npm run dev` (migration only; v2 uses `OBSY_CONFIG_DIR`).

## Configuration (v2)

Obsy keeps its state in a user-owned directory, `~/.config/obsy` on the host, mounted read-write at `/config` in the container (`OBSY_CONFIG_DIR=/config`). Override the host path with `OBSY_CONFIG_DIR_HOST`.

```
~/.config/obsy/
├── services.json    # what to monitor        (UI + hand-editable)
├── alerts.json      # alert rules & channels (UI + hand-editable)
├── secrets.env      # TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID (chmod 600, never shown in the UI)
├── obsy.db          # SQLite: history, check results, alert events (managed by Obsy)
└── backups/         # last 10 versions of each JSON file, written before every UI save
```

- `services.json` is the source of truth for monitored services. The format is documented by the example in [`config/services.example.json`](config/services.example.json): a `version: 2` document with a `services` array, where each service lists its `containers` and `checks`. Edit it by hand or through the UI; Obsy reloads it on change without a restart. An invalid edit is reported with its line number while Obsy keeps the last valid config.
- `secrets.env` holds credentials in `KEY=value` form and must be readable only by you: `chmod 600 ~/.config/obsy/secrets.env`. Compose passes it to the container as environment variables, and it is optional. `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` are used by the Telegram alert channel, which arrives in a later release.
- **Automatic migration:** on first start, if `services.json` does not exist yet and a legacy `apps.json` is available (`/etc/obsy/apps.json` in the container), Obsy converts it into `services.json`. The old file is mounted read-only for this one release only. After the migration you can delete it and remove its mount and `OBSY_APPS_CONFIG_PATH` from `docker-compose.yml`.

## Tailscale-only access

Obsy binds to `127.0.0.1:3001` on the host, so it is not reachable from the network directly. Expose it to your tailnet once, on the VPS:

```bash
sudo tailscale serve --bg 3001
```

This serves Obsy at `https://<vps>.<tailnet>.ts.net`. Obsy exposes write endpoints (config, restart, mute), so keep it reachable only over Tailscale.

## Configure observed applications (legacy)

Legacy (v1): this section describes the old `apps.json` format. Obsy only reads it once, to migrate into `~/.config/obsy/services.json` (see above). `OBSY_APPS_CONFIG` and `OBSY_APPS_CONFIG_PATH` are kept for migration only.


Set `OBSY_APPS_CONFIG` to a JSON array or point `OBSY_APPS_CONFIG_PATH` at a JSON file. The file uses this shape:

```json
[
  {
    "id": "web",
    "name": "Web app",
    "container": "my-web",
    "port": 3000,
    "healthUrl": "http://host.docker.internal:3000/health"
  }
]
```

`healthUrl` is optional. When present, Obsy performs a short HTTP probe and marks a running container as degraded when the endpoint does not respond successfully. Without it, Docker's healthcheck (when configured) is used; a running container without a healthcheck is treated as live.

## Logs API

`GET /api/logs?container=<app id>` returns a container's recent log lines (newest first) by running `docker logs` through the same read-only socket, and `GET /api/logs/stream?container=<app id>` follows them as Server-Sent Events. `container` is always an app `id` from the config above, never a container name. `GET /api/logs?requestId=<id>` without `container` searches every configured container over the last 3 days, so give each container you want searched its own entry (for example a worker next to its web app):

```json
{ "id": "expense-tracker-worker", "name": "Expense Tracker worker", "container": "expense-tracker-worker" }
```

Other parameters: `since` (`15m`, `1h`, `3d`, `today`, or an ISO time with a zone; default `1h`, at most 7 days back), `until` (ISO time), `level` (lowest of `debug`, `info`, `warn`, `error`), `q` (text, at most 100 characters), `requestId`, `event`, and `limit` (default 500, at most 2000). At most 2 reads run at once (a few more wait, the rest get 429), each for at most 10 seconds, and at most 3 live tails, each for at most 15 minutes. Log lines carry user ids: keep Obsy bound to localhost or behind authentication.

## Logs page

`/logs` (in the sidebar, and from each container's details on the Applications tab) reads the Logs API above. Pick an app, a level, a time range (15 min, 1 hour, today, 3 days), search the text, or paste a request id (the code after `ref` in an app error message) to search every configured app over the last 3 days. Click a row to see its JSON and its spans, slowest first; a request id in a row searches for that id. The filters live in the URL, so a link to a search can be shared: `/logs?container=<app id>&since=1h&level=warn&q=text&requestId=<id>&live=1`. The Live switch follows one app's new lines (newest on top, at most 1000 kept, pause and resume available); it closes after 15 minutes, when the server ends it, or when the tab has been hidden for a minute.

## Metrics from the logs

`GET /api/logs/metrics` (every configured app) or `GET /api/logs/metrics?container=<app id>` computes simple numbers from the last 15 minutes of an app's lines, with one `docker logs --since 15m` read per app. The read goes through the same limits as the Logs API, one read per app runs at a time (callers that arrive together share it), and its result is kept for 30 seconds. A read that fails (Docker down, too many reads at once) gives `{ "ok": false, "error": … }` for that app, never an error for the whole reply.

- **Requests** (only for apps whose lines include `request` lines; other apps show nothing): requests per minute (the 15-minute count divided by 15), error rate (status 500 or above, as a share of requests), the number of 429 responses, and p50 and p95 of `ms`, overall and per route template. Percentiles use the nearest-rank method: with `n` sorted values, the p-th percentile is the value at rank `ceil(p / 100 * n)`. Routes with fewer than 5 requests are pooled into one `other` row. An app that has written request lines since Obsy started keeps showing zeros when it is quiet.
- **Worker heartbeat:** time since the newest `tick` line, red after 3 tick intervals (90 seconds; the worker ticks every 30 seconds). A worker is any configured app whose lines include `tick` events, so it needs its own entry in the apps config (the Expense Tracker one is the example under "Logs API" above). Without one, the Expense Tracker card says so instead of showing a heartbeat. A worker silent for the whole 15 minutes leaves nothing to recognise it by, so one whose id or container name contains `worker` shows a red "No tick in 15 min" instead.

They show on an app's card under Applications and as a per-route table at the top of `/logs` for the selected app, and refresh every 15 seconds (a cached read is not repeated).

## Restart containers

The container details panel on the Applications tab has a **Restart container** button. It calls `POST /api/apps/<id>/restart`, which runs `docker restart` on the container configured for that app id; arbitrary container names are never accepted. Requests must carry the `x-obsy-action: restart` header, which stops other websites from triggering restarts through a plain cross-site form post.

Set `OBSY_DISABLE_RESTART=true` to turn the action off; the button is then disabled and the endpoint answers 403.

## Run in Docker

The image uses Next.js standalone output, a multi-stage build, Alpine Node, and a non-root runtime user. Compose runs the container as `OBSY_UID:OBSY_GID` (default `1000:1000`) so that files in `~/.config/obsy` stay owned by you. Configuration is not baked into the image.

```bash
docker compose up --build
```

The legacy flags below only matter for the one-time migration from `apps.json`:

```bash
OBSY_APPS_CONFIG_FILE=/opt/obsy/apps.json docker compose up --build
```

If `OBSY_APPS_CONFIG_FILE` is omitted, Compose mounts `./config/apps.json` (the local default) read-only, and the migration is skipped when it is missing.

The Docker socket is mounted so the collector can run `docker inspect`, `docker stats` and `docker restart`. The `:ro` flag does not restrict what the Docker API allows, so treat access to Obsy as control over Docker. The example also mounts the host's `/proc` and `/` read-only so the resource cards measure the VPS rather than only the Obsy container. Keep the dashboard on Tailscale (see above). Do not make it public without adding authentication first.
