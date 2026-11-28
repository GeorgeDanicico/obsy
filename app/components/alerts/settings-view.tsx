"use client";

import { useEffect, useState } from "react";
import { formatBytes, formatDuration, timeAgo } from "@/app/components/format";
import { Icon } from "@/app/components/icons";
import { Loading } from "@/app/components/loading";
import { usePolling } from "@/app/components/use-polling";
import { write } from "./api";
import { Toggle } from "./chips";
import { TestNotification } from "./test-button";

type FileStatus = { path: string; loadedAt: string | null; lastError?: { message: string; at?: string } };
type SettingsBody = {
  telegram: {
    configured: boolean; enabled: boolean; chatIdMasked: string | null; lastSentAt: string | null; lastError: { message: string; at: string } | null; heldCount: number;
    verify: ({ ok: true; username: string } | { ok: false; error: string }) & { checkedAt: string } | null;
    quietHours: { from: string; to: string } | null; repeat: string | null; notifyResolved: boolean;
  };
  access: { ownerRestricted: boolean };
  integrations: {
    webhook: { configured: boolean; enabled: boolean; urlHost: string | null; events: string[]; signed: boolean; lastSentAt: string | null; lastError: { message: string; at: string } | null };
    tokens: { OBSY_API_TOKEN: boolean; OBSY_AI_TOKEN: boolean; OBSY_WEBHOOK_SECRET: boolean };
    secretsEnvLines: string[];
  };
  config: { dir: string; services: FileStatus; alerts: FileStatus };
  storage: { path?: string; sizeBytes?: number; rows?: Record<string, number>; error?: string; retention: { rawDays: number; hourlyDays: number } };
  collector: { started: boolean; lastSnapshotAt: string | null; lastHistoryWriteAt: string | null; lastLogMetricsAt: string | null; store: { open: boolean; error: string | null }; jobs: { name: string; runs: number; failures: number; lastFinishedAt: string | null; lastError: { message: string; at: string } | null }[] };
  process: { rssBytes: number; uptimeSeconds: number; version: string; node: string };
};

const REPEATS: [string, string][] = [["", "Never"], ["1h", "Every hour"], ["6h", "Every 6 hours"], ["12h", "Every 12 hours"], ["24h", "Every 24 hours"]];

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return <div className="st-row"><span>{label}</span><div>{children}</div></div>;
}

function TelegramCard({ data, reload }: { data: SettingsBody["telegram"]; reload: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [quiet, setQuiet] = useState(Boolean(data.quietHours));
  const [from, setFrom] = useState(data.quietHours?.from ?? "23:00");
  const [to, setTo] = useState(data.quietHours?.to ?? "07:00");
  useEffect(() => { setQuiet(Boolean(data.quietHours)); setFrom(data.quietHours?.from ?? "23:00"); setTo(data.quietHours?.to ?? "07:00"); }, [data.quietHours]);

  async function save(patch: object) {
    setBusy(true);
    setError(null);
    const result = await write("/api/settings/telegram", "PUT", "settings-telegram", patch);
    setBusy(false);
    if (!result.ok) setError(result.errors[0] ?? result.error);
    reload();
  }
  const quietChanged = quiet !== Boolean(data.quietHours) || (quiet && (from !== data.quietHours?.from || to !== data.quietHours?.to));

  return <section className="panel st-card">
    <div className="panel-heading"><div><h2>Telegram</h2><p>Where alerts are sent</p></div>
      <span className={`al-chip ${data.configured && data.verify?.ok !== false ? "al-ok" : "al-firing"}`}>{data.configured ? (data.verify?.ok === false ? "error" : "connected") : "not configured"}</span></div>
    {data.configured
      ? <p className="st-line">{data.verify?.ok ? <>Connected as <strong>@{data.verify.username}</strong> → chat <strong>{data.chatIdMasked}</strong></> : <>Chat <strong>{data.chatIdMasked}</strong>{data.verify && !data.verify.ok ? <span className="text-bad"> · {data.verify.error}</span> : null}</>}</p>
      : <div className="st-setup"><p><strong>Not configured.</strong> Add these two lines to <code>~/.config/obsy/secrets.env</code>, then restart Obsy:</p>
        <pre>{"TELEGRAM_BOT_TOKEN=123456:your-bot-token\nTELEGRAM_CHAT_ID=your-chat-id"}</pre>
        <p className="st-hint">Create the bot with @BotFather; get the chat id by messaging the bot and opening <code>getUpdates</code>. The token is never shown here.</p></div>}
    <Row label="Last sent">{data.lastSentAt ? `${timeAgo(data.lastSentAt)} (${new Date(data.lastSentAt).toLocaleString()})` : "never"}</Row>
    <Row label="Last error">{data.lastError ? <span className="text-bad">{data.lastError.message} <small>({timeAgo(data.lastError.at)})</small></span> : "none"}</Row>
    {data.heldCount ? <Row label="Held (quiet hours)">{data.heldCount} messages</Row> : null}
    <Row label="Send alerts"><Toggle disabled={busy} label="Send alerts to Telegram" on={data.enabled} onChange={(enabled) => void save({ enabled })} /></Row>
    <Row label="Message when resolved"><Toggle disabled={busy} label="Notify when alerts resolve" on={data.notifyResolved} onChange={(notifyResolved) => void save({ notifyResolved })} /></Row>
    <Row label="Remind while critical">
      <select aria-label="Reminder interval" className="al-select" disabled={busy} onChange={(event) => void save({ repeat: event.target.value || null })} value={data.repeat ?? ""}>
        {REPEATS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        {data.repeat && !REPEATS.some(([value]) => value === data.repeat) ? <option value={data.repeat}>{`Every ${data.repeat}`}</option> : null}
      </select></Row>
    <Row label="Quiet hours">
      <div className="st-quiet">
        <Toggle disabled={busy} label="Quiet hours" on={quiet} onChange={setQuiet} />
        {quiet ? <><input aria-label="Quiet hours from" className="al-time" onChange={(event) => setFrom(event.target.value)} type="time" value={from} /><span>to</span><input aria-label="Quiet hours to" className="al-time" onChange={(event) => setTo(event.target.value)} type="time" value={to} /></> : null}
        {quietChanged ? <button className="outline-button" disabled={busy || (quiet && (!from || !to))} onClick={() => void save({ quietHours: quiet ? { from, to } : null })} type="button">Save</button> : null}
      </div>
      <small className="st-hint">Alerts during quiet hours are held and sent as one summary afterwards.</small></Row>
    {error ? <div className="detail-error al-inline-error"><Icon name="alert" size={15} />{error}</div> : null}
    <div className="st-actions"><TestNotification onDone={reload} /></div>
  </section>;
}

const setChip = (isSet: boolean) => <span className={`al-chip ${isSet ? "al-ok" : "al-pending"}`}>{isSet ? "set" : "not set"}</span>;

function IntegrationsCard({ data, reload }: { data: SettingsBody["integrations"]; reload: () => void }) {
  const { webhook, tokens } = data;
  return <section className="panel st-card" aria-label="AI and integrations">
    <div className="panel-heading"><div><h2>AI &amp; integrations</h2><p>A webhook for alerts, a read-only token for an AI agent, and a token that lets it raise its own alerts</p></div>
      <span className={`al-chip ${webhook.configured && webhook.enabled ? "al-ok" : "al-pending"}`}>{!webhook.configured ? "no webhook" : webhook.enabled ? "webhook on" : "webhook off"}</span></div>
    {webhook.configured
      ? <>
        <Row label="Webhook">{webhook.urlHost ?? "—"} <small className="st-hint">{webhook.enabled ? "enabled" : "disabled"} · events: {webhook.events.join(", ") || "none"}</small></Row>
        <Row label="Signing">{webhook.signed ? "signed (HMAC-SHA256)" : <span className="text-bad">UNSIGNED: set OBSY_WEBHOOK_SECRET so the receiver can verify requests</span>}</Row>
        <Row label="Last delivery">{webhook.lastSentAt ? `${timeAgo(webhook.lastSentAt)} (${new Date(webhook.lastSentAt).toLocaleString()})` : "never"}</Row>
        <Row label="Last error">{webhook.lastError ? <span className="text-bad">{webhook.lastError.message} <small>({timeAgo(webhook.lastError.at)})</small></span> : "none"}</Row></>
      : <p className="st-line">No webhook configured. Add <code>channels.webhook</code> with a <code>url</code> to <code>alerts.json</code>; see <code>docs/ai-monitoring.md</code>.</p>}
    <Row label="OBSY_API_TOKEN">{setChip(tokens.OBSY_API_TOKEN)} <small className="st-hint">read-only API for an AI agent</small></Row>
    <Row label="OBSY_AI_TOKEN">{setChip(tokens.OBSY_AI_TOKEN)} <small className="st-hint">lets an AI agent raise its own alerts</small></Row>
    <Row label="OBSY_WEBHOOK_SECRET">{setChip(tokens.OBSY_WEBHOOK_SECRET)} <small className="st-hint">signs webhook requests</small></Row>
    {tokens.OBSY_API_TOKEN && tokens.OBSY_AI_TOKEN && tokens.OBSY_WEBHOOK_SECRET ? null : <div className="st-setup">
      <p>Add to <code>~/.config/obsy/secrets.env</code>, then restart Obsy:</p>
      <pre>{data.secretsEnvLines.join("\n")}</pre>
      <p className="st-hint">Generate each value with <code>openssl rand -hex 32</code>. Values are never shown here.</p></div>}
    {webhook.configured ? <div className="st-actions"><TestNotification onDone={reload} perNotifier /></div> : null}
  </section>;
}

function FileLine({ name, status }: { name: string; status: FileStatus }) {
  return <div className="st-file"><div><strong>{name}</strong><code>{status.path}</code></div>
    {status.lastError ? <div className="detail-error"><Icon name="alert" size={15} />{status.lastError.message}</div> : <span className="al-chip al-ok">OK{status.loadedAt ? ` · ${timeAgo(status.loadedAt)}` : ""}</span>}
  </div>;
}

export function SettingsView() {
  const { data, error, reload } = usePolling<SettingsBody>("/api/settings", 30_000);
  if (!data) return error ? <div className="error-banner"><Icon name="alert" size={16} />{error}</div> : <Loading text="Loading settings…" title="Loading settings" />;
  const { access, config, storage, collector, process: proc } = data;
  const rows = storage.rows ?? {};
  const failing = collector.jobs.filter((job) => job.lastError);

  return <>
    <div className="page-heading"><div><p className="eyebrow">Obsy</p><h1>Settings</h1><p className="subheading">Notifications, access, configuration files and what Obsy itself uses.</p></div></div>
    <div className="st-grid">
      <div className="st-col"><TelegramCard data={data.telegram} reload={reload} /><IntegrationsCard data={data.integrations} reload={reload} /></div>
      <div className="st-col">
        <section className="panel st-card">
          <div className="panel-heading"><div><h2>Access</h2><p>Who can change things</p></div><span className={`al-chip ${access.ownerRestricted ? "al-ok" : "al-pending"}`}>{access.ownerRestricted ? "owner only" : "not restricted"}</span></div>
          {access.ownerRestricted
            ? <p className="st-line">Changes (restart, rules, settings) are accepted only from the owner&apos;s Tailscale login.</p>
            : <p className="st-line">Anyone who can open this page can change rules and restart apps. To restrict this to your Tailscale login, add <code>OBSY_OWNER_LOGIN=you@github</code> to <code>~/.config/obsy/secrets.env</code> and restart Obsy.</p>}
        </section>
        <section className="panel st-card">
          <div className="panel-heading"><div><h2>Config files</h2><p><code>{config.dir}</code></p></div></div>
          <FileLine name="services.json" status={config.services} />
          <FileLine name="alerts.json" status={config.alerts} />
        </section>
        <section className="panel st-card">
          <div className="panel-heading"><div><h2>Storage</h2><p>SQLite history</p></div></div>
          {storage.error ? <div className="detail-error"><Icon name="alert" size={15} />{storage.error}</div> : <>
            <Row label="Database size">{formatBytes(storage.sizeBytes ?? 0)}</Row>
            <Row label="Rows">{Object.entries(rows).map(([table, count]) => `${table.replace(/_/g, " ")} ${count.toLocaleString()}`).join(" · ") || "—"}</Row></>}
          <Row label="Retention">{storage.retention.rawDays} days of 15 s samples, {storage.retention.hourlyDays} days of hourly averages</Row>
        </section>
        <section className="panel st-card">
          <div className="panel-heading"><div><h2>Obsy process</h2><p>Version {proc.version} · Node {proc.node}</p></div></div>
          <Row label="Memory (RSS)">{formatBytes(proc.rssBytes)}</Row>
          <Row label="Uptime">{formatDuration(proc.uptimeSeconds)}</Row>
          <Row label="Collector">{collector.started ? "running" : "stopped"} · last snapshot {timeAgo(collector.lastSnapshotAt)} · history {timeAgo(collector.lastHistoryWriteAt)} · logs {timeAgo(collector.lastLogMetricsAt)}</Row>
          <Row label="Database">{collector.store.open ? "open" : <span className="text-bad">{collector.store.error ?? "closed"}</span>}</Row>
          {failing.length ? failing.map((job) => <div className="detail-error" key={job.name}><Icon name="alert" size={15} />{job.name}: {job.lastError!.message} ({timeAgo(job.lastError!.at)})</div>) : <Row label="Job errors">none</Row>}
        </section>
      </div>
    </div>
  </>;
}
