// Webhook notifier: one signed JSON POST per batch (see docs/plans/monitoring-v2.md, section 6).
// Body:  { version: 1, source: "obsy", host, sentAt, notifications: [...] }
// Signature (only when OBSY_WEBHOOK_SECRET is set):
//   x-obsy-timestamp: <unix seconds>
//   x-obsy-signature: sha256=<hex HMAC-SHA256 of `${timestamp}.${rawBody}` with the secret>
// The secret and the full URL (it may carry a token) never appear in status() or in errors.

import { createHmac } from "node:crypto";
import os from "node:os";

import { mapServicesToApps } from "../../collector/apps";
import { getServicesConfig } from "../../config/services";
import { getAlertsConfig, WEBHOOK_EVENTS, webhookOrigin, type WebhookChannel } from "../config";
import type { AlertNotification, NotificationKind, Notifier } from "../types";

export const DEFAULT_TIMEOUT_MS = 10_000;
export const SIGNATURE_HEADER = "x-obsy-signature";
export const TIMESTAMP_HEADER = "x-obsy-timestamp";

export type WebhookStatus = {
  configured: boolean;
  enabled: boolean;
  /** Origin only, e.g. "https://hooks.example.com" (the path/query may hold a secret). */
  urlHost: string | null;
  events: NotificationKind[];
  /** True when OBSY_WEBHOOK_SECRET is set; otherwise bodies are sent unsigned. */
  signed: boolean;
  lastSentAt: string | null;
  lastError: { message: string; at: string } | null;
};

export type WebhookNotification = {
  eventId: string;
  kind: NotificationKind;
  severity: string;
  ruleId: string;
  ruleName: string;
  target: string;
  targetLabel: string;
  serviceId?: string;
  source?: "ai";
  message: string;
  value: number | null;
  threshold: number;
  unit: string;
  startedAt: string;
  durationMs?: number;
  test?: true;
  path: string;
  links: { status: string; history: string; logs?: string };
};

export type WebhookPayload = { version: 1; source: "obsy"; host: string; sentAt: string; notifications: WebhookNotification[] };

export type WebhookNotifierOptions = {
  fetch?: typeof fetch;
  env?: Record<string, string | undefined>;
  now?: () => number;
  hostname?: string;
  channel?: () => Promise<WebhookChannel | null>;
  log?: (message: string) => void;
  /** The monitored containers with their app ids (the `id` that /api/history and /api/logs take). */
  apps?: () => Promise<readonly AppRef[]>;
};

/** A container of a service and its app id. */
export type AppRef = { id: string; serviceId: string; container: string };

async function defaultApps(): Promise<readonly AppRef[]> {
  try {
    return mapServicesToApps(await getServicesConfig());
  } catch {
    return [];
  }
}

async function defaultChannel(): Promise<WebhookChannel | null> {
  try {
    return (await getAlertsConfig()).channels?.webhook ?? null;
  } catch {
    return null;
  }
}

/**
 * Links to the read API for the data behind a notification. A container alert's target is
 * "<serviceId>:<container name>"; its links use that container's app id (a worker's own logs, not the web app's).
 */
export function linksFor(n: AlertNotification, apps: readonly AppRef[] = []): WebhookNotification["links"] {
  const [targetService, detail] = n.target.split(":");
  const app = n.serviceId && targetService === n.serviceId && detail ? apps.find((a) => a.serviceId === n.serviceId && a.container === detail) : undefined;
  const id = encodeURIComponent(app?.id ?? n.serviceId ?? n.target);
  let history: string;
  if (n.metric.startsWith("host.") || (!n.serviceId && n.target.split(":")[0] === "host")) history = "/api/history?scope=host&range=1h";
  else if (n.metric.startsWith("check.")) history = `/api/history?scope=check&id=${encodeURIComponent(n.target)}&range=1h`;
  else if (n.metric.startsWith("container.")) history = `/api/history?scope=container&id=${id}&range=1h`;
  else history = `/api/history?scope=service&id=${id}&range=1h`;
  const links: WebhookNotification["links"] = { status: "/api/status", history };
  if (n.serviceId) links.logs = `/api/logs?container=${id}&since=15m&level=warn`;
  return links;
}

export function toWebhookNotification(n: AlertNotification, apps: readonly AppRef[] = []): WebhookNotification {
  return {
    eventId: n.eventId,
    kind: n.kind,
    severity: n.severity,
    ruleId: n.ruleId,
    ruleName: n.ruleName,
    target: n.target,
    targetLabel: n.targetLabel,
    ...(n.serviceId !== undefined ? { serviceId: n.serviceId } : {}),
    ...(n.source ? { source: n.source } : {}),
    message: n.message,
    value: n.value,
    threshold: n.threshold,
    unit: n.unit,
    startedAt: new Date(n.startedAt).toISOString(),
    ...(n.kind !== "firing" ? { durationMs: n.durationMs } : {}),
    ...(n.test ? { test: true as const } : {}),
    path: n.link,
    links: linksFor(n, apps),
  };
}

export function sign(secret: string, timestamp: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

export class WebhookNotifier implements Notifier {
  readonly name = "webhook";

  private readonly fetchImpl: typeof fetch;
  private readonly env: Record<string, string | undefined>;
  private readonly now: () => number;
  private readonly hostname: string;
  private readonly channel: () => Promise<WebhookChannel | null>;
  private readonly log: (message: string) => void;
  private readonly apps: () => Promise<readonly AppRef[]>;

  private lastSentAt: number | null = null;
  private lastError: { message: string; at: number } | null = null;
  private last: WebhookChannel | null = null;

  constructor(options: WebhookNotifierOptions = {}) {
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.env = options.env ?? process.env;
    this.now = options.now ?? Date.now;
    this.hostname = options.hostname ?? (process.env.OBSY_HOSTNAME || os.hostname());
    this.channel = options.channel ?? defaultChannel;
    this.log = options.log ?? ((message) => console.error(`[obsy] ${message}`));
    this.apps = options.apps ?? defaultApps;
  }

  private secret(): string | null {
    return this.env.OBSY_WEBHOOK_SECRET?.trim() || null;
  }

  status(): WebhookStatus {
    const urlHost = webhookOrigin(this.last?.url);
    return {
      configured: !!this.last?.url,
      enabled: !!this.last?.enabled,
      urlHost,
      events: this.last?.events ?? (this.last ? ["firing", "resolved"] : []),
      signed: this.secret() !== null,
      lastSentAt: this.lastSentAt === null ? null : new Date(this.lastSentAt).toISOString(),
      lastError: this.lastError ? { message: this.lastError.message, at: new Date(this.lastError.at).toISOString() } : null,
    };
  }

  /** Reads alerts.json now, so status() is right even before the first delivery (Settings page). */
  async refresh(): Promise<WebhookStatus> {
    this.last = await this.channel();
    return this.status();
  }

  async deliver(batch: readonly AlertNotification[]): Promise<void> {
    const settings = await this.channel();
    this.last = settings;
    if (!settings || !settings.enabled || !settings.url) return;
    const events = settings.events ?? (["firing", "resolved"] as NotificationKind[]);
    const selected = batch.filter((n) => n.test || (WEBHOOK_EVENTS.includes(n.kind) && events.includes(n.kind)));
    if (!selected.length) return;

    const apps = await this.apps().catch(() => []);
    const payload: WebhookPayload = {
      version: 1,
      source: "obsy",
      host: this.hostname,
      sentAt: new Date(this.now()).toISOString(),
      notifications: selected.map((n) => toWebhookNotification(n, apps)),
    };
    const body = JSON.stringify(payload);
    const timestamp = String(Math.floor(this.now() / 1000));
    const headers: Record<string, string> = { "content-type": "application/json", "user-agent": "obsy-webhook/1", [TIMESTAMP_HEADER]: timestamp };
    const secret = this.secret();
    if (secret) headers[SIGNATURE_HEADER] = sign(secret, timestamp, body);

    const timeoutMs = settings.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let status: number;
    try {
      const response = await this.fetchImpl(settings.url, { method: "POST", headers, body, signal: controller.signal, redirect: "manual" });
      status = response.status;
      await response.body?.cancel().catch(() => {});
    } catch (error) {
      const message = controller.signal.aborted ? `Webhook request timed out after ${Math.round(timeoutMs / 1000)} s` : `Webhook request failed: ${this.scrub(error, settings.url)}`;
      this.lastError = { message, at: this.now() };
      throw new Error(message);
    } finally {
      clearTimeout(timer);
    }

    if (status >= 200 && status < 300) {
      this.lastSentAt = this.now();
      this.lastError = null;
      return;
    }
    const message = `Webhook receiver answered HTTP ${status}`;
    this.lastError = { message, at: this.now() };
    // A client error (bad URL, rejected body, 3xx) will not fix itself: do not make the queue retry it.
    // 408 and 429 are transient. A test notification reports the failure.
    if (status >= 300 && status < 500 && status !== 408 && status !== 429) {
      this.log(`webhook: ${message}`);
      if (selected.some((n) => n.test)) throw new Error(message);
      return;
    }
    throw new Error(message);
  }

  private scrub(error: unknown, url: string): string {
    const text = error instanceof Error ? error.message : String(error);
    const cause = (error as { cause?: { code?: string } })?.cause?.code;
    return `${text.split(url).join("<url>")}${cause ? ` (${cause})` : ""}`.slice(0, 300);
  }
}
