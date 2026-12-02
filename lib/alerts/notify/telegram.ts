// Telegram notifier: one sendMessage per batch, quiet hours, readable errors. The bot token never leaves this file.

import os from "node:os";

import { getAlertsConfig, resolveAlertsConfig, type ResolvedAlertsConfig } from "../config";
import type { AlertNotification, Notifier } from "../types";
import { formatBatch, formatQuietSummary, minutesOfDay, type FormatOptions } from "./format";

export const DEFAULT_API_BASE = "https://api.telegram.org";
export const REQUEST_TIMEOUT_MS = 10_000;
/** A longer `retry_after` than this is not waited for in-process: the error surfaces and the queue retries later. */
export const MAX_RETRY_AFTER_S = 60;
export const MAX_HELD = 100;
/**
 * The end-of-quiet-hours timer wakes at least this often and re-checks the wall clock: a delay computed from
 * wall-clock minutes is an hour off across a DST change (spring forward: the summary would come an hour late).
 */
export const MAX_TIMER_MS = 30 * 60_000;

export type TelegramStatus = {
  configured: boolean;
  enabled: boolean;
  /** e.g. "…4321" */
  chatIdMasked: string | null;
  lastSentAt: string | null;
  lastError: { message: string; at: string } | null;
  heldCount: number;
};

type ChannelSettings = ResolvedAlertsConfig["channels"]["telegram"];

export type TelegramNotifierOptions = {
  fetch?: typeof fetch;
  env?: Record<string, string | undefined>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  hostname?: string;
  channel?: () => Promise<ChannelSettings>;
  log?: (message: string) => void;
  /** Schedules the end-of-quiet-hours flush. Default: an unref'd setTimeout. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
};

async function defaultChannel(): Promise<ChannelSettings> {
  try {
    return resolveAlertsConfig(await getAlertsConfig()).channels.telegram;
  } catch {
    return { enabled: true, notifyResolved: true, quietHours: null, repeat: null };
  }
}

// AI events raised without a dedupeKey share rule ("ai") and target, so each is its own event.
const key = (n: AlertNotification) => (n.source === "ai" ? `ai#${n.eventId}` : `${n.ruleId}@${n.target}`);
const resolvedName = (n: AlertNotification) => n.targetLabel + (n.ruleId === "service-down" ? "" : ` (${n.ruleName})`);

function parseClock(text: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(text);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

export class TelegramNotifier implements Notifier {
  readonly name = "telegram";
  private readonly fetchImpl: typeof fetch;
  private readonly env: Record<string, string | undefined>;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;
  private readonly hostname: string;
  private readonly channel: () => Promise<ChannelSettings>;
  private readonly log: (message: string) => void;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  private held: AlertNotification[] = [];
  private resolvedOvernight: string[] = [];
  private lastSentAt: number | null = null;
  private lastError: { message: string; at: number } | null = null;
  private loggedMissing = false;
  private lastEnabled = true;
  private timer: unknown = null;

  constructor(options: TelegramNotifierOptions = {}) {
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.env = options.env ?? process.env;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
    this.hostname = options.hostname ?? (process.env.OBSY_HOSTNAME || os.hostname());
    this.channel = options.channel ?? defaultChannel;
    this.log = options.log ?? ((message) => console.error(`[obsy] ${message}`));
    this.setTimer =
      options.setTimer ??
      ((fn, ms) => {
        const handle = setTimeout(fn, ms);
        handle.unref?.();
        return handle;
      });
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  // ---- configuration ----

  private credentials(): { token: string; chatId: string } | null {
    const token = this.env.TELEGRAM_BOT_TOKEN?.trim();
    const chatId = this.env.TELEGRAM_CHAT_ID?.trim();
    return token && chatId ? { token, chatId } : null;
  }

  private apiBase(): string {
    return (this.env.OBSY_TELEGRAM_API_BASE?.trim() || DEFAULT_API_BASE).replace(/\/+$/, "");
  }

  private formatOptions(): FormatOptions {
    return { hostname: this.hostname, timezone: this.env.OBSY_TIMEZONE, publicUrl: this.env.OBSY_PUBLIC_URL };
  }

  status(): TelegramStatus {
    const credentials = this.credentials();
    return {
      configured: credentials !== null,
      enabled: this.lastEnabled,
      chatIdMasked: credentials ? `…${credentials.chatId.slice(-4)}` : null,
      lastSentAt: this.lastSentAt === null ? null : new Date(this.lastSentAt).toISOString(),
      lastError: this.lastError ? { message: this.lastError.message, at: new Date(this.lastError.at).toISOString() } : null,
      heldCount: this.held.length,
    };
  }

  /** Calls getMe: the bot username for the Settings page. */
  async verify(): Promise<{ ok: true; username: string } | { ok: false; error: string }> {
    const credentials = this.credentials();
    if (!credentials) return { ok: false, error: "TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID are not set" };
    try {
      const response = await this.request(credentials.token, "getMe", undefined);
      if (response.ok) return { ok: true, username: String((response.body as { result?: { username?: string } }).result?.username ?? "") };
      return { ok: false, error: this.describeHttpError(response.status, response.body) };
    } catch (error) {
      return { ok: false, error: this.scrub(error instanceof Error ? error.message : String(error), credentials.token) };
    }
  }

  // ---- delivery ----

  async deliver(batch: readonly AlertNotification[]): Promise<void> {
    const settings = await this.channel();
    this.lastEnabled = settings.enabled;
    if (!settings.enabled) return;
    const credentials = this.credentials();
    if (!credentials) {
      if (!this.loggedMissing) {
        this.loggedMissing = true;
        this.log("telegram notifier skipped: TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID are not set");
      }
      return;
    }
    this.loggedMissing = false;

    const quiet = this.inQuietHours(settings);
    if (!quiet) await this.flushHeld(credentials, true);

    const immediate: AlertNotification[] = [];
    for (const n of batch) {
      if (quiet && !n.test && n.severity !== "critical") this.hold(n);
      else immediate.push(n);
    }
    if (quiet) this.armTimer(settings);
    if (immediate.length) await this.send(credentials, formatBatch(immediate, this.formatOptions()), immediate.some((n) => n.test));
  }

  private hold(n: AlertNotification) {
    if (n.kind === "resolved") {
      const index = this.held.findIndex((h) => key(h) === key(n));
      if (index >= 0) this.held.splice(index, 1);
      this.resolvedOvernight.push(resolvedName(n));
      if (this.resolvedOvernight.length > MAX_HELD) this.resolvedOvernight.shift();
      return;
    }
    const index = this.held.findIndex((h) => key(h) === key(n));
    if (index >= 0) this.held.splice(index, 1);
    this.held.push(n);
    if (this.held.length > MAX_HELD) this.held.shift();
  }

  private inQuietHours(settings: ChannelSettings): boolean {
    const window = this.window(settings);
    if (!window) return false;
    const minute = minutesOfDay(this.now(), this.env.OBSY_TIMEZONE);
    return window.from <= window.to ? minute >= window.from && minute < window.to : minute >= window.from || minute < window.to;
  }

  private window(settings: ChannelSettings): { from: number; to: number } | null {
    const quiet = settings.quietHours;
    if (!quiet) return null;
    const from = parseClock(quiet.from);
    const to = parseClock(quiet.to);
    return from === null || to === null || from === to ? null : { from, to };
  }

  /** Flushes the held items at the end of the window, even when no new notification arrives. */
  private armTimer(settings: ChannelSettings) {
    if (this.timer !== null) return;
    const window = this.window(settings);
    if (!window) return;
    const nowMs = this.now();
    const minutesLeft = (window.to - minutesOfDay(nowMs, this.env.OBSY_TIMEZONE) + 1440) % 1440 || 1440;
    const secondsIntoMinute = Math.floor(nowMs / 1000) % 60;
    const delay = Math.min(MAX_TIMER_MS, Math.max(1000, minutesLeft * 60_000 - secondsIntoMinute * 1000));
    this.timer = this.setTimer(() => {
      this.timer = null;
      void this.onTimer();
    }, delay);
  }

  private async onTimer() {
    try {
      const settings = await this.channel();
      const credentials = this.credentials();
      if (!credentials || !settings.enabled) return;
      if (this.inQuietHours(settings)) return void this.armTimer(settings);
      await this.flushHeld(credentials, false);
    } catch {
      // lastError is recorded by send(); the items stay held and go out with the next delivery.
    }
  }

  private async flushHeld(credentials: { token: string; chatId: string }, rethrow: boolean) {
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
    if (!this.held.length && !this.resolvedOvernight.length) return;
    const text = formatQuietSummary(this.held, this.resolvedOvernight, this.formatOptions());
    try {
      await this.send(credentials, text, false);
      this.held = [];
      this.resolvedOvernight = [];
    } catch (error) {
      if (rethrow) return; // the new batch must still go out; the summary stays held
      throw error;
    }
  }

  private async send(credentials: { token: string; chatId: string }, text: string, isTest: boolean): Promise<void> {
    const body = { chat_id: credentials.chatId, text, parse_mode: "HTML", disable_web_page_preview: true };
    let response: { ok: boolean; status: number; body: unknown };
    try {
      response = await this.request(credentials.token, "sendMessage", body);
      if (response.status === 429) {
        const wait = Number((response.body as { parameters?: { retry_after?: number } }).parameters?.retry_after ?? 1);
        if (wait > MAX_RETRY_AFTER_S) throw new Error(`Telegram rate limit: retry after ${wait} s`);
        await this.sleep((Number.isFinite(wait) ? wait : 1) * 1000);
        response = await this.request(credentials.token, "sendMessage", body);
      }
    } catch (error) {
      const message = this.scrub(error instanceof Error ? error.message : String(error), credentials.token);
      this.lastError = { message, at: this.now() };
      throw new Error(message);
    }
    if (response.ok) {
      this.lastSentAt = this.now();
      this.lastError = null;
      return;
    }
    const message = this.describeHttpError(response.status, response.body);
    this.lastError = { message, at: this.now() };
    // Bad token/chat will not fix itself: do not make the queue retry it. A test notification reports it.
    if (response.status >= 400 && response.status < 500 && response.status !== 429) {
      this.log(`telegram: ${message}`);
      if (isTest) throw new Error(message);
      return;
    }
    throw new Error(message);
  }

  private describeHttpError(status: number, body: unknown): string {
    const description = String((body as { description?: string } | null)?.description ?? "").slice(0, 200);
    if (status === 401) return `Telegram rejected the bot token (401 Unauthorized): check TELEGRAM_BOT_TOKEN in secrets.env`;
    if (status === 400 && /chat not found/i.test(description)) return `Telegram chat not found (400): check TELEGRAM_CHAT_ID and that the bot was started in that chat`;
    if (status === 403) return `Telegram refused the message (403): ${description || "the bot was blocked or removed from the chat"}`;
    if (status === 429) return `Telegram rate limit (429) persisted after waiting`;
    return `Telegram API error ${status}${description ? `: ${description}` : ""}`;
  }

  private scrub(message: string, token: string): string {
    return message.split(token).join("***").replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot***");
  }

  private async request(token: string, method: string, body: unknown): Promise<{ ok: boolean; status: number; body: unknown }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(`${this.apiBase()}/bot${token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      let parsed: unknown = null;
      try {
        parsed = await response.json();
      } catch {
        parsed = null;
      }
      return { ok: response.ok, status: response.status, body: parsed };
    } catch (error) {
      if (controller.signal.aborted) throw new Error(`Telegram request timed out after ${Math.round(this.timeoutMs / 1000)} s`);
      const cause = (error as { cause?: { code?: string } })?.cause?.code;
      throw new Error(`Telegram request failed: ${error instanceof Error ? error.message : String(error)}${cause ? ` (${cause})` : ""}`);
    } finally {
      clearTimeout(timer);
    }
  }
}

