// Telegram updates poller: long-polls getUpdates for ack button taps (obsy has no public URL, so no webhook) and
// mirrors acks made elsewhere (the web UI) onto the Telegram messages that carry the alert.
// The bot token never reaches this file: requests go through the notifier's signed `TelegramBotApi`.

import type { AckResult } from "../engine";
import type { AlertEvent } from "../../store/types";
import { parseAckCallback } from "./format";
import type { TelegramBotApi, TelegramUpdatesStatus } from "./telegram";

/** Server-side long-poll wait (s). */
export const POLL_TIMEOUT_S = 25;
/** Client-side timeout of one getUpdates call: the long poll plus a margin. */
export const POLL_REQUEST_TIMEOUT_MS = 35_000;
export const BACKOFF_START_MS = 1_000;
export const BACKOFF_MAX_MS = 60_000;
/** Wait after a 409 Conflict (webhook set / another poller) and between checks while the bot isn't configured. */
export const CONFLICT_RETRY_MS = 60_000;
export const UNCONFIGURED_RECHECK_MS = 60_000;
/** On the first poll after start, taps on messages older than this are dropped (backlog from while obsy was down). */
export const BACKLOG_MAX_AGE_MS = 10 * 60_000;

/** The parts of the store the poller reads (lazily resolved: the store may be unavailable). */
export type PollerStore = {
  getAlertEvent(id: string): AlertEvent | null;
  eventsForTelegramMessage(chatId: string, messageId: number): string[];
  telegramMessagesForEvent(eventId: string): { chatId: string; messageId: number }[];
};

/** The notifier surface the poller uses (`TelegramNotifier` satisfies it). */
export type PollerTelegram = {
  api(): TelegramBotApi;
  answerCallback(callbackQueryId: string, text?: string): Promise<boolean>;
  markAcknowledged(chatId: string, messageId: number, ackLines: string[], remainingEventIds: string[]): Promise<boolean>;
  ackLine(by: string, at: number, what?: string): string;
};

export type TelegramUpdatePollerOptions = {
  telegram: PollerTelegram;
  /** The engine's `ack` (stores it, stops reminders, notifies `onAck` listeners). */
  ack(eventId: string, ack: { by: string; source: "telegram" }): AckResult;
  /** Returns the store, or null / throws when it is unavailable. Called per use. */
  store(): PollerStore | null;
  /** Read on every callback (TELEGRAM_ALLOWED_USER_IDS). Default: process.env. */
  env?: Record<string, string | undefined>;
  now?: () => number;
  /** Resolves after `ms`, or early when `signal` aborts. Default: an unref'd setTimeout. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  log?: (message: string) => void;
};

type TgUser = { id?: number; username?: string; first_name?: string };
type TgMessage = { message_id?: number; date?: number; chat?: { id?: number | string } };
type TgCallbackQuery = { id?: string; from?: TgUser; message?: TgMessage; data?: string };
type TgUpdate = { update_id?: number; callback_query?: TgCallbackQuery };

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal.addEventListener("abort", done, { once: true });
  });
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Parses TELEGRAM_ALLOWED_USER_IDS: null when unset/blank (anyone in the chat); otherwise the numeric ids (may be empty: nobody). */
export function parseAllowedUserIds(value: string | undefined): Set<string> | null {
  if (!value || !value.trim()) return null;
  const ids = value
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^-?\d+$/.test(s));
  return new Set(ids.map((s) => String(BigInt(s))));
}

/** "@username", else the first name, else the numeric id. */
export function ackerName(from: TgUser | undefined): string {
  const username = from?.username?.trim();
  if (username) return `@${username}`;
  const first = from?.first_name?.trim();
  if (first) return first;
  return from?.id !== undefined ? String(from.id) : "someone";
}

export class TelegramUpdatePoller {
  private readonly telegram: PollerTelegram;
  private readonly ackFn: TelegramUpdatePollerOptions["ack"];
  private readonly storeFn: TelegramUpdatePollerOptions["store"];
  private readonly env: Record<string, string | undefined>;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly log: (message: string) => void;

  private running = false;
  private controller: AbortController | null = null;
  private loop: Promise<void> | null = null;
  private offset: number | undefined = undefined;
  private lastPollAt: number | null = null;
  private lastError: { message: string; at: number } | null = null;
  /** `chatId:messageId` → the tail of that message's edit chain (removed once it settles). */
  private readonly edits = new Map<string, Promise<void>>();

  constructor(options: TelegramUpdatePollerOptions) {
    this.telegram = options.telegram;
    this.ackFn = options.ack;
    this.storeFn = options.store;
    this.env = options.env ?? process.env;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? defaultSleep;
    this.log = options.log ?? ((message) => console.error(`[obsy] ${message}`));
  }

  status(): TelegramUpdatesStatus {
    return {
      running: this.running,
      lastPollAt: this.lastPollAt === null ? null : new Date(this.lastPollAt).toISOString(),
      lastError: this.lastError ? { message: this.lastError.message, at: new Date(this.lastError.at).toISOString() } : null,
    };
  }

  /** Starts the poll loop (idempotent). */
  start(): void {
    if (this.running) return;
    this.running = true;
    const controller = new AbortController();
    this.controller = controller;
    this.loop = this.run(controller.signal).catch((error) => {
      // run() handles its own errors; this is a last resort so the promise never rejects unhandled.
      this.log(`telegram updates: poller stopped: ${messageOf(error)}`);
      this.running = false;
    });
  }

  /** Stops the loop and aborts the in-flight request. Resolves when the loop has exited. */
  stop(): Promise<void> {
    this.running = false;
    this.controller?.abort();
    this.controller = null;
    const loop = this.loop ?? Promise.resolve();
    this.loop = null;
    return loop;
  }

  private fail(message: string) {
    this.lastError = { message, at: this.now() };
  }

  private async run(signal: AbortSignal): Promise<void> {
    await Promise.resolve(); // start() returns (and records the loop) before any request is made
    let backoff = BACKOFF_START_MS;
    let firstPoll = true;
    const api = this.telegram.api();
    while (!signal.aborted) {
      if (!api.configured()) {
        await this.sleep(UNCONFIGURED_RECHECK_MS, signal);
        continue;
      }
      // The first poll only collects the backlog (no long wait), so live taps are never mistaken for backlog.
      const body: Record<string, unknown> = { timeout: firstPoll ? 0 : POLL_TIMEOUT_S, allowed_updates: ["callback_query"] };
      if (this.offset !== undefined) body.offset = this.offset;
      let response: Awaited<ReturnType<TelegramBotApi["request"]>>;
      try {
        response = await api.request("getUpdates", body, { timeoutMs: POLL_REQUEST_TIMEOUT_MS, signal });
      } catch (error) {
        if (signal.aborted) break;
        this.fail(`Telegram updates: ${messageOf(error)}; retrying in ${Math.round(backoff / 1000)} s`);
        await this.sleep(backoff, signal);
        backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
        continue;
      }
      if (signal.aborted) break;

      if (!response.ok) {
        if (response.status === 409) {
          const description = String((response.body as { description?: string } | null)?.description ?? "").slice(0, 200);
          this.fail(
            `Telegram refused getUpdates (409 Conflict${description ? `: ${description}` : ""}): a webhook is set for this bot or another process is polling it. ` +
              `Remove the webhook (Bot API deleteWebhook) or stop the other poller; retrying every ${CONFLICT_RETRY_MS / 1000} s`,
          );
          await this.sleep(CONFLICT_RETRY_MS, signal);
          continue;
        }
        if (response.status === 401) {
          this.fail(`${api.describeError(401, response.body)}; ack buttons are disabled until obsy restarts`);
          this.log(`telegram updates: ${this.lastError!.message}`);
          this.running = false;
          break;
        }
        const retryAfter = Number((response.body as { parameters?: { retry_after?: number } } | null)?.parameters?.retry_after);
        const wait = response.status === 429 && retryAfter > 0 ? Math.min(retryAfter * 1000, BACKOFF_MAX_MS) : backoff;
        this.fail(`Telegram updates: ${api.describeError(response.status, response.body)}; retrying in ${Math.round(wait / 1000)} s`);
        await this.sleep(wait, signal);
        backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
        continue;
      }

      backoff = BACKOFF_START_MS;
      this.lastPollAt = this.now();
      this.lastError = null;
      const result = (response.body as { result?: unknown } | null)?.result;
      const updates: TgUpdate[] = Array.isArray(result) ? (result as TgUpdate[]) : [];
      const skipStale = firstPoll;
      firstPoll = false;
      for (const update of updates) {
        if (typeof update?.update_id === "number" && Number.isFinite(update.update_id)) {
          this.offset = Math.max(this.offset ?? 0, update.update_id + 1);
        }
        if (skipStale && this.isStale(update)) {
          await this.answerExpired(update);
          continue;
        }
        try {
          await this.handleUpdate(update);
        } catch (error) {
          this.log(`telegram updates: could not handle update ${update?.update_id}: ${messageOf(error)}`);
        }
        if (signal.aborted) break;
      }
    }
  }

  /** Backlog from before start: the message the button belongs to is older than BACKLOG_MAX_AGE_MS (or has no date). */
  private isStale(update: TgUpdate): boolean {
    const date = update?.callback_query?.message?.date;
    if (typeof date !== "number") return true;
    return this.now() - date * 1000 > BACKLOG_MAX_AGE_MS;
  }

  private allowed(query: TgCallbackQuery, chatId: string | null): boolean {
    const configured = this.telegram.api().chatId();
    if (!configured || chatId === null || chatId !== configured.trim()) return false;
    const allowedUsers = parseAllowedUserIds(this.env.TELEGRAM_ALLOWED_USER_IDS);
    if (allowedUsers === null) return true;
    const userId = query.from?.id;
    return typeof userId === "number" && Number.isInteger(userId) && allowedUsers.has(String(userId));
  }

  private openStore(): PollerStore | null {
    try {
      return this.storeFn();
    } catch (error) {
      this.log(`telegram updates: the database is not available: ${messageOf(error)}`);
      return null;
    }
  }

  /** Handles one update (exposed for tests through the loop only). Never throws for malformed input. */
  private async handleUpdate(update: TgUpdate): Promise<void> {
    const query = update?.callback_query;
    if (!query || typeof query.id !== "string") return;
    const rawChat = query.message?.chat?.id;
    const chatId = typeof rawChat === "number" || typeof rawChat === "string" ? String(rawChat) : null;
    const messageId = query.message?.message_id;
    if (!this.allowed(query, chatId) || typeof messageId !== "number") {
      await this.telegram.answerCallback(query.id, "Not allowed");
      return;
    }
    const parsed = parseAckCallback(query.data);
    if (!parsed) {
      await this.telegram.answerCallback(query.id);
      return;
    }
    const by = ackerName(query.from);
    const store = this.openStore();
    const linked = store ? this.safe(() => store.eventsForTelegramMessage(chatId!, messageId), null) : null;

    let answer: string;
    const lines: string[] = [];
    if (parsed.kind === "one") {
      const result = this.ackFn(parsed.eventId, { by, source: "telegram" });
      if (!result.ok) {
        answer = result.error === "not-found" ? "Alert not found" : "Could not save the acknowledgement, try again";
      } else if (result.changed) {
        answer = "Acknowledged";
        const what = linked && linked.length > 1 ? result.event.message : undefined;
        lines.push(this.telegram.ackLine(by, result.event.ackedAt ?? this.now(), what));
      } else {
        answer = `Already acknowledged by ${result.event.ackedBy ?? "someone"}`;
      }
    } else {
      if (!linked) {
        answer = store ? "Alert not found" : "Could not save the acknowledgement, try again";
      } else if (!linked.length) {
        answer = "Alert not found";
      } else {
        const changed: AlertEvent[] = [];
        let failed = 0;
        let alreadyBy: string | null = null;
        for (const eventId of linked) {
          const result = this.ackFn(eventId, { by, source: "telegram" });
          if (!result.ok) {
            if (result.error === "store-unavailable") failed += 1;
            continue;
          }
          if (result.changed) changed.push(result.event);
          else alreadyBy ??= result.event.ackedBy;
        }
        if (changed.length) {
          answer = changed.length === 1 ? "Acknowledged" : `Acknowledged ${changed.length} alerts`;
          const at = changed[0].ackedAt ?? this.now();
          const what = changed.length === 1 ? (linked.length > 1 ? changed[0].message : undefined) : `All ${changed.length} alerts`;
          lines.push(this.telegram.ackLine(by, at, what));
        } else if (failed) {
          answer = "Could not save the acknowledgement, try again";
        } else if (alreadyBy !== null) {
          answer = `Already acknowledged by ${alreadyBy}`;
        } else {
          answer = "Alert not found";
        }
      }
    }

    await this.telegram.answerCallback(query.id, answer);
    // Without the store the remaining events are unknown: leave the message as it is.
    if (!store || !linked) return;
    // Remaining events are read inside the chained step, after any earlier edit of this message has finished.
    await this.editMessage(chatId!, messageId, () => this.telegram.markAcknowledged(chatId!, messageId, lines, this.remaining(store, linked)));
  }

  /** Answers a dropped backlog tap so the client's spinner stops. Best effort: never throws. */
  private async answerExpired(update: TgUpdate): Promise<void> {
    const id = update?.callback_query?.id;
    if (typeof id !== "string") return;
    try {
      await this.telegram.answerCallback(id, "Expired, tap again");
    } catch (error) {
      this.log(`telegram updates: could not answer an expired tap: ${messageOf(error)}`);
    }
  }

  /**
   * Runs `step` after every earlier edit of the same message has settled. `markAcknowledged` reads the message's last
   * text, awaits the edit and only then stores the new text: two overlapping edits would drop an ack line or bring
   * back a stale button. Never rejects.
   */
  private editMessage(chatId: string, messageId: number, step: () => Promise<unknown>): Promise<void> {
    const key = `${chatId}:${messageId}`;
    const previous = this.edits.get(key) ?? Promise.resolve();
    const next = previous
      .then(step)
      .then(
        () => undefined,
        (error) => this.log(`telegram updates: could not update the alert message: ${messageOf(error)}`),
      );
    this.edits.set(key, next);
    void next.then(() => {
      if (this.edits.get(key) === next) this.edits.delete(key);
    });
    return next;
  }

  /** Linked events whose stored event is still unacked (unknown state counts as remaining: keep its button). */
  private remaining(store: PollerStore, linked: string[]): string[] {
    return linked.filter((id) => {
      const event = this.safe(() => store.getAlertEvent(id), undefined);
      if (event === undefined) return true;
      return event !== null && event.ackedAt === null;
    });
  }

  private safe<T, F>(fn: () => T, fallback: F): T | F {
    try {
      return fn();
    } catch (error) {
      this.log(`telegram updates: store read failed: ${messageOf(error)}`);
      return fallback;
    }
  }

  /**
   * Mirrors an ack made elsewhere (the web UI) onto every Telegram message linked to the event: adds the ack line
   * and drops its button. Acks from Telegram are skipped (the poller already edited that message). Never throws.
   */
  async syncAck(event: AlertEvent): Promise<void> {
    if (event.ackSource === "telegram" || event.ackedAt === null) return;
    try {
      const store = this.openStore();
      if (!store) return;
      const messages = this.safe(() => store.telegramMessagesForEvent(event.id), [] as { chatId: string; messageId: number }[]);
      const at = event.ackedAt;
      for (const { chatId, messageId } of messages) {
        await this.editMessage(chatId, messageId, () => {
          const linked = this.safe(() => store.eventsForTelegramMessage(chatId, messageId), [event.id]);
          const what = linked.length > 1 ? event.message : undefined;
          return this.telegram.markAcknowledged(chatId, messageId, [this.telegram.ackLine(event.ackedBy ?? "someone", at, what)], this.remaining(store, linked));
        });
      }
    } catch (error) {
      this.log(`telegram updates: could not update the alert message: ${messageOf(error)}`);
    }
  }
}
