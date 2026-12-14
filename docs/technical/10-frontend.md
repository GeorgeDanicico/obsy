# Frontend

This document describes the pages, how they get data, and the shared UI components.

Source files: `app/layout.tsx`, `app/(dashboard)/**`, `app/components/**`, `app/globals.css`.

## 1. Principles

- **Client components that poll.** Pages are React client components. They fetch JSON from `/api/*` and refresh it on an interval. The server renders only the shell.
- **No UI library, no chart library, no CSS framework.** All styles are in `app/globals.css`. Charts are hand-written SVG.
- **URL state.** The range (`?range=`) and the log filters live in the URL, so links can be shared. A range change replaces the history entry (`router.replace`). Only log filter changes can add a history entry, so the back button works for them.
- **Pure helpers.** Formatting, chart math and form models are pure functions with tests. Components stay thin.

## 2. Routes and layout

```mermaid
flowchart TB
    Root["app/layout.tsx<br/>‹html› ‹body›"] --> DL["app/(dashboard)/layout.tsx<br/>AppShell (sidebar, hostname)<br/>dynamic = force-dynamic"]
    DL --> P1["/  page.tsx — Overview"]
    DL --> P2["/services  services/page.tsx"]
    DL --> P3["/services/new  new-service.tsx"]
    DL --> P4["/services/[id]  service-detail.tsx"]
    DL --> P5["/services/[id]/edit  service-editor.tsx"]
    DL --> P6["/host  host-view.tsx + processes.tsx"]
    DL --> P7["/logs  logs-view.tsx"]
    DL --> P8["/alerts  AlertsView"]
    DL --> P9["/settings  SettingsView"]
```

The route group `(dashboard)` shares the `AppShell` (`app/components/shell.tsx`): the sidebar with six links and the host name.
The layout is dynamic, because the host name comes from the environment at run time.

## 3. Data fetching

### 3.1 `usePolling(url, intervalMs)`

`app/components/use-polling.ts` is the one data hook.

```mermaid
stateDiagram-v2
    [*] --> Fetching: mount / url changed
    Fetching --> Idle: response (data or error)
    Idle --> Fetching: interval elapsed and tab visible
    Idle --> Paused: tab hidden
    Paused --> Fetching: tab visible again (catch up at once)
```

- `intervalMs = 0` fetches one time.
- A new request aborts the previous one (`AbortController`).
- Data from an old URL is never returned for a new URL.
- On an error, the last good data stays, and `error` is set. The Overview page shows "Showing the last data".
- `reload()` fetches now.

### 3.2 Polling intervals

| Page | Endpoint | Interval |
| --- | --- | --- |
| Overview | `/api/status` | 15 s |
| Services list | `/api/status`, `/api/services` | 15 s, 30 s |
| Service detail | `/api/status`, `/api/metrics` | 15 s |
| Service detail | `/api/logs/metrics` (all apps, own `setInterval` in `useLogMetrics`, does not pause while the tab is hidden) | 15 s |
| Service detail | `/api/history?scope=service…`, `/api/history?scope=check…` | 60 s |
| Host | `/api/metrics` (live values, processes) | 5 s |
| Host | `/api/history?scope=host…` | 60 s |
| Logs | `/api/logs?…` | When the query changes (no polling) |
| Logs | `/api/logs/metrics?container=…` (only in app mode with live tail off; `useLogMetrics`) | 15 s |
| Alerts | `/api/alerts` | 15 s |
| Settings | `/api/settings` | 30 s |
| Add / edit service | `/api/services`, `/api/services/discover` | once |

The 5 s polling of `/api/metrics` on the Host page costs almost nothing: the server returns the cached snapshot (refreshed every 15 s). It also keeps the "UI active" flag on, so the collector reads the process list.

### 3.3 Writes

Write calls add the action header, for example:

```ts
fetch(`/api/apps/${encodeURIComponent(app.id)}/restart`, {
  method: "POST",
  headers: { "x-obsy-action": "restart" },
  cache: "no-store",
});
```

Service edits also send `If-Match: <version>`. On `409`, the editor offers to load the current version.

## 4. Pages

| Page | Main files | Notes |
| --- | --- | --- |
| Overview | `app/(dashboard)/page.tsx`, `components/status/overview-parts.tsx`, `components/status/service-row.tsx`, `components/metric-card.tsx` | Banner, active-alert strip, service rows (uptime numbers, `UptimeBars`, response-time sparkline), host cards, recent incidents, collector footer. |
| Services list | `services/page.tsx` | Status from `/api/status`, config from `/api/services`, reorder. |
| Add service | `services/new/new-service.tsx`, `services/service-form.tsx`, `services/form-model.ts` | Discovery candidates fill the form. Dry-run validation while typing. |
| Service detail | `services/[id]/service-detail.tsx`, `components/restart-control.tsx`, `components/log-metrics.tsx` | Range picker; charts; containers with restart (confirm step); checks; request metrics; link to logs. |
| Edit service | `services/[id]/edit/service-editor.tsx` | Same form; version conflict handling; delete. |
| Host | `host/host-view.tsx`, `host/processes.tsx` | Five charts (CPU and Load average with min–max bands); top processes table. |
| Logs | `logs/logs-view.tsx`, `logs/log-row.tsx`, `logs/use-logs-result.ts`, `logs/use-live-tail.ts` | Filters in the URL; row details with spans; live tail read with `fetch` and a stream reader (not `EventSource`, so that 429, 400 and 404 answers keep their status). |
| Alerts | `components/alerts/alerts-view.tsx`, `active-alerts.tsx`, `rules-table.tsx`, `add-rule-form.tsx`, `history.tsx`, `test-button.tsx`, `chips.tsx` | All alert controls. `test-button.tsx` is the test-alert picker (generic, rule-based, AI-style, with optional severity). `chips.tsx` has `AckButton` (Acknowledge, which calls `POST /api/alerts/events/:id/ack` with `x-obsy-action: alerts-ack`), `AckChip` (who acked, and how) and `TestBadge`. `history.tsx` has the **Show tests** toggle (`test=exclude` when off) and shows an ack chip or button per event. `active-alerts.tsx` shows an Acknowledge button on firing alerts that are not acked. |
| Settings | `components/alerts/settings-view.tsx` | Telegram, AI & integrations, access, config files, storage, collector, process. |

## 5. Charts (`app/components/charts/*` and two files in `app/components/`)

| Component | Purpose |
| --- | --- |
| `TimeSeriesChart` | SVG line or area chart. Several series, optional min–max band, time axis, y-axis ticks, hover tooltip. Width from `use-element-width.ts` (ResizeObserver). Gaps where a value is null. |
| `UptimeBars` | One bar per UTC day (90 by default; fewer on narrow screens). Color by percent. Tooltip with the day, the percent and the check counts. |
| `RangePicker` | 1 h, 24 h, 7 d, 30 d. Writes `?range=` (`use-range.ts`). |
| `StatusDot`, `UptimeBadge` (`Status.tsx`) | Status dot, and the uptime percent badge. |
| `helpers.ts` | Pure math: range to window and points, "nice" axis ticks, path building, value formatting. Tested. |
| `app/components/chart-panel.tsx` | A titled card around a chart. |
| `app/components/sparkline.tsx` | A small polyline for cards, and a progress bar. |

Range to points: 1 h → 60, 24 h → 96, 7 d → 168, 30 d → 120.

## 6. Formatting (`app/components/format.ts`)

Shared formatters: bytes (`formatBytes`), rates (`formatRate`), percentages (`formatPercent`), relative time (`timeAgo`), durations in seconds (`formatDuration`), spans in milliseconds (`formatSpan`), latencies (`formatMs`).
Use them instead of new formatting code, so all pages show values the same way.

## 7. Styles

`app/globals.css` holds all styles: layout, sidebar, cards, tables, charts, forms, and media queries for small screens.
`app/globals-css.test.ts` checks that the braces in the file are balanced. An unclosed block once put the Services styles inside a mobile-only media query and broke the desktop layout.
