// Telegram notifier: one sendMessage per batch, quiet hours, readable errors, ack buttons and message edits.
// The bot token never leaves this file: callers get `api()`, which signs requests without exposing it.

import os from "node:os";

import { getAlertsConfig, resolveAlertsConfig, type ResolvedAlertsConfig } from "../config";
import type { AlertNotification, Notifier } from "../types";
import {
  ackKeyboard,
  alertLines,
  appendLines,
  formatAckLine,
  formatBatch,
  formatQuietSummary,
  markAlertLinesAcknowledged,
  minutesOfDay,
  remainingAckKeyboard,
  type FormatOptions,
  type InlineKeyboard,
} from "./format";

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
/** Sent messages (HTML + keyboard) remembered for later edits; the oldest is forgotten first. */
export const MAX_REMEMBERED_MESSAGES = 200;

/**
 * What was sent (and last edited to), so an ack can rewrite the message: its HTML, its keyboard, and the line of each
 * alert (by event id) whose dot turns orange once that alert is acknowledged.
 */
export type SentMessage = { html: string; keyboard: InlineKeyboard; lines: Record<string, string> };

/** Where sent alert messages are recorded (the runtime wires the store's `telegram_messages` and `telegram_message_texts`). */
export type TelegramMessageLog = {
  link(chatId: string, messageId: number, eventIds: string[], sentAt: number): void;
  /** Oldest first. */
  forEvent(eventId: string): { chatId: string; messageId: number }[];
  /** Saves (or replaces) a message's text, so it can still be edited after a restart. */
  saveText?(chatId: string, messageId: number, message: SentMessage, sentAt: number): void;
  /** The saved text, or null. */
  text?(chatId: string, messageId: number): SentMessage | null;
};

export type TelegramResponse = { ok: boolean; status: number; body: unknown };

/** Signed Bot API access for code outside this module (the updates poller): the token itself is never exposed. */
export type TelegramBotApi = {
  /** Both TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are set. */
  configured(): boolean;
  /** The configured TELEGRAM_CHAT_ID, or null. */
  chatId(): string | null;
  /**
   * POSTs `method` with a JSON body. Resolves with any HTTP status (check `ok`); rejects on network errors, timeout
   * (default 10 s) or `signal` abort, with the token scrubbed from the message. Rejects when not configured.
   */
  request(method: string, body?: unknown, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<TelegramResponse>;
  /** A readable, token-free message for a non-ok response. */
  describeError(status: number, body: unknown): string;
};

type Credentials = { token: string; chatId: string };
type SendExtras = { keyboard?: InlineKeyboard; replyTo?: number };

export type TelegramStatus = {
  configured: boolean;
  enabled: boolean;
  /** e.g. "…4321" */
  chatIdMasked: string | null;
  lastSentAt: string | null;
  lastError: { message: string; at: string } | null;
  heldCount: number;
  /** The updates poller (ack buttons), once the runtime attached one. */
  updates?: TelegramUpdatesStatus;
};

/** Status of the getUpdates poller that receives ack button taps (see telegram-updates.ts). */
export type TelegramUpdatesStatus = {
  running: boolean;
  lastPollAt: string | null;
  lastError: { message: string; at: string } | null;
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
  /** Records which alert events a sent message carries. Default: a no-op. Errors are logged, never fail a delivery. */
  messages?: TelegramMessageLog;
};

const NO_MESSAGES: TelegramMessageLog = { link: () => {}, forEvent: () => [] };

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
  private readonly messages: TelegramMessageLog;
  /** `${chatId}:${messageId}` → what was sent, for markAcknowledged (a cache of the message log's texts). Map order = age. */
  private readonly sent = new Map<string, SentMessage>();

  private held: AlertNotification[] = [];
  private resolvedOvernight: string[] = [];
  private lastSentAt: number | null = null;
  private lastError: { message: string; at: number } | null = null;
  private loggedMissing = false;
  private lastEnabled = true;
  private timer: unknown = null;
  private updatesStatus: (() => TelegramUpdatesStatus) | null = null;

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
    this.messages = options.messages ?? NO_MESSAGES;
  }

  // ---- configuration ----

  private credentials(): Credentials | null {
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
      ...(this.updatesStatus ? { updates: this.updatesStatus() } : {}),
    };
  }

  /** Includes the updates poller's status in `status()` (the runtime wires it). */
  setUpdatesStatus(source: (() => TelegramUpdatesStatus) | null): void {
    this.updatesStatus = source;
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
    if (immediate.length) await this.sendBatch(credentials, immediate);
  }

  private async sendBatch(credentials: Credentials, batch: AlertNotification[]) {
    const text = formatBatch(batch, this.formatOptions());
    const isTest = batch.some((n) => n.test);
    const buttons = ackKeyboard(batch);
    const replyTo = buttons ? undefined : this.replyTarget(credentials.chatId, batch);
    const sent = await this.send(credentials, text, isTest, { keyboard: buttons?.keyboard, replyTo });
    if (sent && buttons) {
      const lines = alertLines(batch, this.formatOptions());
      this.linkSent(credentials.chatId, sent.messageId, { html: text, keyboard: sent.keyboardSent ? buttons.keyboard : [], lines }, buttons.eventIds);
    }
  }

  /** A resolved-only batch for one event threads under the most recent message of that event in the configured chat. */
  private replyTarget(chatId: string, batch: readonly AlertNotification[]): number | undefined {
    if (!batch.length || batch.some((n) => n.kind !== "resolved")) return undefined;
    const eventId = batch[0].eventId;
    if (!eventId || batch.some((n) => n.eventId !== eventId)) return undefined;
    try {
      const linked = this.messages.forEvent(eventId).filter((m) => m.chatId === chatId);
      return linked.length ? linked[linked.length - 1].messageId : undefined;
    } catch (error) {
      this.log(`telegram: could not look up the alert message to reply to: ${this.errorText(error, null)}`);
      return undefined;
    }
  }

  private linkSent(chatId: string, messageId: number, message: SentMessage, eventIds: string[]) {
    this.remember(chatId, messageId, message);
    const now = this.now();
    try {
      this.messages.link(chatId, messageId, eventIds, now);
      this.messages.saveText?.(chatId, messageId, message, now);
    } catch (error) {
      this.log(`telegram: could not record the sent message: ${this.errorText(error, null)}`);
    }
  }

  private remember(chatId: string, messageId: number, message: SentMessage) {
    const id = `${chatId}:${messageId}`;
    this.sent.delete(id);
    this.sent.set(id, message);
    while (this.sent.size > MAX_REMEMBERED_MESSAGES) this.sent.delete(this.sent.keys().next().value as string);
  }

  /** The message as last sent or edited: from memory, else from the message log (after a restart). */
  private sentMessage(chatId: string, messageId: number): SentMessage | null {
    const cached = this.sent.get(`${chatId}:${messageId}`);
    if (cached) return cached;
    try {
      return this.messages.text?.(chatId, messageId) ?? null;
    } catch (error) {
      this.log(`telegram: could not read the saved message: ${this.errorText(error, null)}`);
      return null;
    }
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

  private async flushHeld(credentials: Credentials, rethrow: boolean) {
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
    if (!this.held.length && !this.resolvedOvernight.length) return;
    const text = formatQuietSummary(this.held, this.resolvedOvernight, this.formatOptions());
    const buttons = ackKeyboard(this.held);
    try {
      const sent = await this.send(credentials, text, false, { keyboard: buttons?.keyboard });
      if (sent && buttons) {
        const lines = alertLines(this.held, this.formatOptions(), false);
        this.linkSent(credentials.chatId, sent.messageId, { html: text, keyboard: sent.keyboardSent ? buttons.keyboard : [], lines }, buttons.eventIds);
      }
      this.held = [];
      this.resolvedOvernight = [];
    } catch (error) {
      if (rethrow) return; // the new batch must still go out; the summary stays held
      throw error;
    }
  }

  /**
   * Returns the sent `message_id` and whether the keyboard went with it (null when Telegram refused the message with a
   * non-retryable 4xx, or did not return an id). A 400 about the keyboard is retried once without it: the alert matters more.
   */
  private async send(credentials: Credentials, text: string, isTest: boolean, extras: SendExtras = {}): Promise<{ messageId: number; keyboardSent: boolean } | null> {
    const body: Record<string, unknown> = { chat_id: credentials.chatId, text, parse_mode: "HTML", disable_web_page_preview: true };
    if (extras.keyboard?.length) body.reply_markup = { inline_keyboard: extras.keyboard };
    if (extras.replyTo !== undefined) body.reply_parameters = { message_id: extras.replyTo, allow_sending_without_reply: true };
    let response: TelegramResponse;
    try {
      response = await this.request(credentials.token, "sendMessage", body);
      if (response.status === 429) {
        const wait = Number((response.body as { parameters?: { retry_after?: number } }).parameters?.retry_after ?? 1);
        if (wait > MAX_RETRY_AFTER_S) throw new Error(`Telegram rate limit: retry after ${wait} s`);
        await this.sleep((Number.isFinite(wait) ? wait : 1) * 1000);
        response = await this.request(credentials.token, "sendMessage", body);
      }
      if (response.status === 400 && body.reply_markup && /markup|button|keyboard/i.test(String((response.body as { description?: string } | null)?.description ?? ""))) {
        this.log(`telegram: ${this.describeHttpError(response.status, response.body)}; sending without ack buttons`);
        delete body.reply_markup;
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
      const messageId = Number((response.body as { result?: { message_id?: unknown } } | null)?.result?.message_id);
      return Number.isSafeInteger(messageId) ? { messageId, keyboardSent: body.reply_markup !== undefined } : null;
    }
    const message = this.describeHttpError(response.status, response.body);
    this.lastError = { message, at: this.now() };
    // Bad token/chat will not fix itself: do not make the queue retry it. A test notification reports it.
    if (response.status >= 400 && response.status < 500 && response.status !== 429) {
      this.log(`telegram: ${message}`);
      if (isTest) throw new Error(message);
      return null;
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

  private scrub(message: string, token: string | null): string {
    return (token ? message.split(token).join("***") : message).replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot***");
  }

  private errorText(error: unknown, token: string | null): string {
    const message = error instanceof Error ? error.message : String(error);
    return this.scrub(message, token);
  }

  private async request(
    token: string,
    method: string,
    body: unknown,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<TelegramResponse> {
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onAbort = () => controller.abort();
    if (options.signal?.aborted) controller.abort();
    else options.signal?.addEventListener("abort", onAbort, { once: true });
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
      if (timedOut) throw new Error(`Telegram request timed out after ${Math.round(timeoutMs / 1000)} s`);
      if (controller.signal.aborted) throw new Error("Telegram request aborted");
      const cause = (error as { cause?: { code?: string } })?.cause?.code;
      throw new Error(`Telegram request failed: ${error instanceof Error ? error.message : String(error)}${cause ? ` (${cause})` : ""}`);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  // ---- acknowledgements (used by the updates poller) ----

  /** Token-free Bot API access. Credentials are read on every call, like the notifier itself. */
  api(): TelegramBotApi {
    return {
      configured: () => this.credentials() !== null,
      chatId: () => this.credentials()?.chatId ?? null,
      request: async (method, body, options) => {
        const credentials = this.credentials();
        if (!credentials) throw new Error("TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID are not set");
        try {
          return await this.request(credentials.token, method, body, options);
        } catch (error) {
          throw new Error(this.errorText(error, credentials.token));
        }
      },
      describeError: (status, body) => this.describeHttpError(status, body),
    };
  }

  /** "👀 Acknowledged by @george at 14:02" in OBSY_TIMEZONE (HTML, escaped), for `markAcknowledged`. */
  ackLine(by: string, at: number, what?: string): string {
    return formatAckLine(by, at, this.env.OBSY_TIMEZONE, what);
  }

  /** Answers a button tap (stops the client's spinner). Never throws; false when it failed. */
  async answerCallback(callbackQueryId: string, text?: string): Promise<boolean> {
    const body: Record<string, unknown> = { callback_query_id: callbackQueryId };
    if (text) body.text = Array.from(text).slice(0, 200).join(""); // by code point: never half an emoji
    return this.edit("answerCallbackQuery", body);
  }

  /**
   * After an ack: turns the dot of every acknowledged alert of the message (linked, not in `remainingEventIds`) orange,
   * appends `ackLines` (HTML, e.g. from `ackLine`) and keeps only the buttons of `remainingEventIds` ("Ack all" only
   * while 2+ remain; none → keyboard removed). The message text comes from memory, else from the message log; without
   * either (sent before this was saved, or pruned) only the keyboard is removed, and only when nothing remains.
   * Never throws; "message is not modified" counts as success. Returns false when Telegram refused or was unreachable.
   */
  async markAcknowledged(chatId: string, messageId: number, ackLines: string[], remainingEventIds: string[]): Promise<boolean> {
    const original = this.sentMessage(chatId, messageId);
    if (!original) {
      if (remainingEventIds.length) return true;
      return this.edit("editMessageReplyMarkup", { chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } });
    }
    const remaining = new Set(remainingEventIds);
    const acked = Object.entries(original.lines ?? {}).filter(([eventId]) => !remaining.has(eventId)).map(([, line]) => line);
    const keyboard = remainingAckKeyboard(original.keyboard, remainingEventIds);
    const html = appendLines(markAlertLinesAcknowledged(original.html, acked), ackLines);
    let ok: boolean;
    if (html !== original.html) {
      // One call: editMessageText without reply_markup would drop the keyboard, so it carries the new one.
      const body: Record<string, unknown> = { chat_id: chatId, message_id: messageId, text: html, parse_mode: "HTML", disable_web_page_preview: true };
      if (keyboard.length) body.reply_markup = { inline_keyboard: keyboard };
      ok = await this.edit("editMessageText", body);
    } else {
      ok = await this.edit("editMessageReplyMarkup", { chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: keyboard } });
    }
    if (ok) {
      const updated: SentMessage = { ...original, html, keyboard };
      this.remember(chatId, messageId, updated);
      try {
        this.messages.saveText?.(chatId, messageId, updated, this.now());
      } catch (error) {
        this.log(`telegram: could not save the edited message: ${this.errorText(error, null)}`);
      }
    }
    return ok;
  }

  private async edit(method: string, body: Record<string, unknown>): Promise<boolean> {
    const credentials = this.credentials();
    if (!credentials) return false;
    try {
      const response = await this.request(credentials.token, method, body);
      if (response.ok) return true;
      const description = String((response.body as { description?: string } | null)?.description ?? "");
      if (response.status === 400 && /message is not modified/i.test(description)) return true;
      this.log(`telegram: ${method} failed: ${this.describeHttpError(response.status, response.body)}`);
      return false;
    } catch (error) {
      this.log(`telegram: ${method} failed: ${this.errorText(error, credentials.token)}`);
      return false;
    }
  }
}

