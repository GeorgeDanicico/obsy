import { afterEach, describe, expect, it, vi } from "vitest";
import { openStore } from "../../store/store";
import type { Store } from "../../store/types";
import { createAlertEngine } from "../engine";
import { createNotificationQueue } from "../queue";
import type { TelegramBotApi, TelegramResponse } from "./telegram";
import { TelegramNotifier } from "./telegram";
import {
  BACKLOG_MAX_AGE_MS,
  BACKOFF_MAX_MS,
  BACKOFF_START_MS,
  CONFLICT_RETRY_MS,
  TelegramUpdatePoller,
  UNCONFIGURED_RECHECK_MS,
  ackerName,
  parseAllowedUserIds,
} from "./telegram-updates";

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
const CHAT = "-1001234";

const stores: Store[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

type Reply = TelegramResponse | Error | (() => Promise<TelegramResponse>);

function event(id: string, message = `alert ${id}`) {
  return { id, ruleId: "host-memory", target: "host", severity: "critical", state: "firing", value: 95, threshold: 90, message, source: "rules", startedAt: NOW - 60_000, resolvedAt: null };
}

function tap(updateId: number, data: string, options: { chat?: string | number; messageId?: number; from?: Record<string, unknown>; date?: number } = {}) {
  return {
    update_id: updateId,
    callback_query: {
      id: `cb${updateId}`,
      from: options.from ?? { id: 42, username: "george", first_name: "George" },
      message: { message_id: options.messageId ?? 100, date: options.date ?? Math.floor(NOW / 1000) - 60, chat: { id: options.chat ?? Number(CHAT) } },
      data,
    },
  };
}
const ok = (result: unknown[]): TelegramResponse => ({ ok: true, status: 200, body: { ok: true, result } });

/**
 * A poller over a real in-memory store and engine, with a scripted getUpdates. When the script runs out the
 * harness stops the poller, so `await done` ends the test's loop deterministically.
 */
function setup(options: { replies?: Reply[]; env?: Record<string, string | undefined>; configured?: () => boolean; chatId?: string | null } = {}) {
  const store = openStore(":memory:");
  stores.push(store);
  const queue = createNotificationQueue({ notifiers: [], log: () => {} });
  const engine = createAlertEngine({ queue, now: () => NOW, openStore: () => store, log: () => {} });
  const replies = [...(options.replies ?? [])];
  const requests: { method: string; body: Record<string, unknown>; options?: { timeoutMs?: number; signal?: AbortSignal } }[] = [];
  const sleeps: number[] = [];
  const logs: string[] = [];
  let poller!: TelegramUpdatePoller;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => (resolveDone = resolve));
  const finish = () => {
    void poller.stop().then(resolveDone);
  };

  const api: TelegramBotApi = {
    configured: options.configured ?? (() => true),
    chatId: () => (options.chatId === undefined ? CHAT : options.chatId),
    request: async (method, body, opts) => {
      requests.push({ method, body: body as Record<string, unknown>, options: opts });
      const reply = replies.shift();
      if (!reply) {
        finish();
        // Like a long poll aborted by stop().
        throw new Error("Telegram request aborted");
      }
      if (reply instanceof Error) throw reply;
      if (typeof reply === "function") return reply();
      return reply;
    },
    describeError: (status) => `Telegram API error ${status}`,
  };
  const telegram = {
    api: () => api,
    answerCallback: vi.fn(async (_id: string, _text?: string) => true),
    markAcknowledged: vi.fn(async (_chatId: string, _messageId: number, _lines: string[], _remaining: string[]) => true),
    ackLine: (by: string, _at: number, what?: string) => `ACK ${what ? `${what} ` : ""}by ${by}`,
  };
  poller = new TelegramUpdatePoller({
    telegram,
    ack: (id, ack) => engine.ack(id, ack),
    store: () => store,
    env: options.env ?? {},
    now: () => NOW,
    sleep: async (ms) => {
      sleeps.push(ms);
      // Safety net against a runaway loop in a broken implementation.
      if (sleeps.length > 50) finish();
    },
    log: (m) => logs.push(m),
  });
  const seed = (messageId: number, ids: string[]) => {
    for (const id of ids) store.insertAlertEvent(event(id));
    store.linkTelegramMessage({ chatId: CHAT, messageId, eventIds: ids, sentAt: NOW - 60_000 });
  };
  const run = async () => {
    poller.start();
    await done;
  };
  return { store, engine, poller, telegram, requests, sleeps, logs, seed, run, finish };
}

describe("callback handling", () => {
  it("acks an allowed tap, answers it and edits the message", async () => {
    const h = setup({ replies: [ok([tap(5, "ack:e1")])] });
    h.seed(100, ["e1", "e2"]);
    await h.run();

    expect(h.store.getAlertEvent("e1")).toMatchObject({ ackedAt: NOW, ackedBy: "@george", ackSource: "telegram" });
    expect(h.store.getAlertEvent("e2")!.ackedAt).toBeNull();
    expect(h.telegram.answerCallback).toHaveBeenCalledWith("cb5", "Acknowledged");
    expect(h.telegram.markAcknowledged).toHaveBeenCalledWith(CHAT, 100, ["ACK alert e1 by @george"], ["e2"]);
  });

  it("names the acker by first name when there is no username", async () => {
    const h = setup({ replies: [ok([tap(5, "ack:e1", { from: { id: 42, first_name: "George" } })])] });
    h.seed(100, ["e1"]);
    await h.run();
    expect(h.store.getAlertEvent("e1")!.ackedBy).toBe("George");
    expect(h.telegram.markAcknowledged).toHaveBeenCalledWith(CHAT, 100, ["ACK by George"], []);
  });

  it("refuses a tap from another chat and acks nothing", async () => {
    const h = setup({ replies: [ok([tap(5, "ack:e1", { chat: -999 })])] });
    h.seed(100, ["e1"]);
    await h.run();
    expect(h.store.getAlertEvent("e1")!.ackedAt).toBeNull();
    expect(h.telegram.answerCallback).toHaveBeenCalledWith("cb5", "Not allowed");
    expect(h.telegram.markAcknowledged).not.toHaveBeenCalled();
  });

  it("refuses a user not in TELEGRAM_ALLOWED_USER_IDS and accepts one that is", async () => {
    const h = setup({
      replies: [ok([tap(5, "ack:e1", { from: { id: 7, username: "mallory" } }), tap(6, "ack:e2", { messageId: 101 })])],
      env: { TELEGRAM_ALLOWED_USER_IDS: " 42, 43 " },
    });
    h.seed(100, ["e1"]);
    h.seed(101, ["e2"]);
    await h.run();
    expect(h.store.getAlertEvent("e1")!.ackedAt).toBeNull();
    expect(h.telegram.answerCallback).toHaveBeenCalledWith("cb5", "Not allowed");
    expect(h.store.getAlertEvent("e2")!.ackedBy).toBe("@george");
    expect(h.telegram.answerCallback).toHaveBeenCalledWith("cb6", "Acknowledged");
    expect(h.telegram.markAcknowledged).toHaveBeenCalledTimes(1);
  });

  it("refuses everyone when TELEGRAM_ALLOWED_USER_IDS holds no valid id", async () => {
    const h = setup({ replies: [ok([tap(5, "ack:e1")])], env: { TELEGRAM_ALLOWED_USER_IDS: "george" } });
    h.seed(100, ["e1"]);
    await h.run();
    expect(h.store.getAlertEvent("e1")!.ackedAt).toBeNull();
    expect(h.telegram.answerCallback).toHaveBeenCalledWith("cb5", "Not allowed");
  });

  it("refuses when no chat is configured", async () => {
    const h = setup({ replies: [ok([tap(5, "ack:e1")])], chatId: null });
    h.seed(100, ["e1"]);
    await h.run();
    expect(h.store.getAlertEvent("e1")!.ackedAt).toBeNull();
    expect(h.telegram.answerCallback).toHaveBeenCalledWith("cb5", "Not allowed");
  });

  it("ackall acks every event linked to the message, also those beyond the button cap", async () => {
    const ids = Array.from({ length: 25 }, (_, i) => `e${i}`);
    const h = setup({ replies: [ok([tap(5, "ackall")])] });
    h.seed(100, ids);
    h.engine.ack("e3", { by: "alice", source: "web" });
    await h.run();
    for (const id of ids) expect(h.store.getAlertEvent(id)!.ackedAt).not.toBeNull();
    expect(h.store.getAlertEvent("e3")!.ackedBy).toBe("alice"); // first ack wins
    expect(h.telegram.answerCallback).toHaveBeenCalledWith("cb5", "Acknowledged 24 alerts");
    expect(h.telegram.markAcknowledged).toHaveBeenCalledWith(CHAT, 100, ["ACK All 24 alerts by @george"], []);
  });

  it("answers 'Already acknowledged by X' and still syncs the buttons", async () => {
    const h = setup({ replies: [ok([tap(5, "ack:e1")])] });
    h.seed(100, ["e1", "e2"]);
    h.engine.ack("e1", { by: "alice", source: "web" });
    await h.run();
    expect(h.telegram.answerCallback).toHaveBeenCalledWith("cb5", "Already acknowledged by alice");
    expect(h.telegram.markAcknowledged).toHaveBeenCalledWith(CHAT, 100, [], ["e2"]);
    expect(h.store.getAlertEvent("e1")!.ackedBy).toBe("alice");
  });

  it("answers 'Alert not found' for an unknown event", async () => {
    const h = setup({ replies: [ok([tap(5, "ack:nope")])] });
    h.seed(100, ["e1"]);
    await h.run();
    expect(h.telegram.answerCallback).toHaveBeenCalledWith("cb5", "Alert not found");
    expect(h.store.getAlertEvent("e1")!.ackedAt).toBeNull();
  });

  it("answers an unknown button without acking", async () => {
    const h = setup({ replies: [ok([tap(5, "something-else")])] });
    h.seed(100, ["e1"]);
    await h.run();
    expect(h.telegram.answerCallback).toHaveBeenCalledWith("cb5");
    expect(h.store.getAlertEvent("e1")!.ackedAt).toBeNull();
  });

  it("one failing update does not stop the others", async () => {
    const h = setup({ replies: [ok([tap(5, "ack:e1"), tap(6, "ack:e2", { messageId: 101 })])] });
    h.seed(100, ["e1"]);
    h.seed(101, ["e2"]);
    h.telegram.answerCallback.mockImplementationOnce(async () => {
      throw new Error("boom");
    });
    await h.run();
    expect(h.store.getAlertEvent("e2")!.ackedAt).not.toBeNull();
    expect(h.telegram.answerCallback).toHaveBeenCalledWith("cb6", "Acknowledged");
    expect(h.logs.some((l) => l.includes("boom"))).toBe(true);
  });

  it("ignores malformed updates", async () => {
    const h = setup({ replies: [ok([]), ok([null, { update_id: 3 }, { update_id: 4, callback_query: { id: "x" } }, "junk"])] });
    await h.run();
    expect(h.telegram.answerCallback).toHaveBeenCalledWith("x", "Not allowed");
    expect(h.requests[2].body.offset).toBe(5);
  });
});

describe("poll loop", () => {
  it("long-polls getUpdates for callback queries and advances the offset", async () => {
    const h = setup({ replies: [ok([tap(7, "x"), tap(9, "x")]), ok([]), ok([tap(10, "x")])] });
    await h.run();
    const polls = h.requests.filter((r) => r.method === "getUpdates");
    expect(polls[0].body).toEqual({ timeout: 0, allowed_updates: ["callback_query"] });
    expect(polls[1].body).toEqual({ timeout: 25, allowed_updates: ["callback_query"], offset: 10 });
    expect(polls[2].body.offset).toBe(10);
    expect(polls[3].body.offset).toBe(11);
    expect(polls[0].options?.timeoutMs).toBe(35_000);
    expect(polls[0].options?.signal).toBeInstanceOf(AbortSignal);
    expect(h.poller.status().lastPollAt).toBe(new Date(NOW).toISOString());
  });

  it("drops first-poll taps on messages older than 10 minutes, but not later ones", async () => {
    const old = Math.floor((NOW - BACKLOG_MAX_AGE_MS - 60_000) / 1000);
    const h = setup({ replies: [ok([tap(1, "ack:e1", { date: old }), tap(2, "ack:e2", { messageId: 101 })]), ok([tap(3, "ack:e3", { messageId: 102, date: old })])] });
    h.seed(100, ["e1"]);
    h.seed(101, ["e2"]);
    h.seed(102, ["e3"]);
    await h.run();
    expect(h.store.getAlertEvent("e1")!.ackedAt).toBeNull();
    expect(h.store.getAlertEvent("e2")!.ackedAt).not.toBeNull();
    expect(h.store.getAlertEvent("e3")!.ackedAt).not.toBeNull();
    expect(h.requests[1].body.offset).toBe(3); // the dropped backlog is consumed too
    expect(h.telegram.answerCallback).toHaveBeenCalledWith("cb1", "Expired, tap again");
    expect(h.telegram.markAcknowledged).not.toHaveBeenCalledWith(CHAT, 100, expect.anything(), expect.anything());
  });

  it("a failing answer to a dropped tap does not stop the loop", async () => {
    const old = Math.floor((NOW - BACKLOG_MAX_AGE_MS - 60_000) / 1000);
    const h = setup({ replies: [ok([tap(1, "ack:e1", { date: old }), tap(2, "ack:e2", { messageId: 101 })])] });
    h.seed(100, ["e1"]);
    h.seed(101, ["e2"]);
    h.telegram.answerCallback.mockImplementationOnce(async () => {
      throw new Error("unreachable");
    });
    await h.run();
    expect(h.store.getAlertEvent("e1")!.ackedAt).toBeNull();
    expect(h.store.getAlertEvent("e2")!.ackedAt).not.toBeNull();
    expect(h.logs.some((l) => l.includes("unreachable"))).toBe(true);
  });

  it("backs off on network errors (doubling, capped at 60 s) and resets after a success", async () => {
    const errors = Array.from({ length: 8 }, () => new Error("Telegram request failed: fetch failed (ECONNREFUSED)"));
    const h = setup({ replies: [...errors, ok([]), new Error("again")] });
    await h.run();
    expect(h.sleeps).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, BACKOFF_START_MS]);
    expect(Math.max(...h.sleeps)).toBe(BACKOFF_MAX_MS);
    expect(h.poller.status().lastError?.message).toContain("again");
  });

  it("clears lastError after a successful poll", async () => {
    const h = setup({ replies: [new Error("down"), ok([])] });
    await h.run();
    // The last scripted request ran out (stop): the error before it was cleared by the success.
    expect(h.poller.status().lastError).toBeNull();
  });

  it("on 409 records why and retries every 60 s without throwing", async () => {
    const conflict: TelegramResponse = { ok: false, status: 409, body: { ok: false, description: "Conflict: can't use getUpdates method while webhook is active" } };
    const h = setup({ replies: [conflict, conflict] });
    await h.run();
    expect(h.sleeps).toEqual([CONFLICT_RETRY_MS, CONFLICT_RETRY_MS]);
    const status = h.poller.status();
    expect(status.lastError?.message).toMatch(/409 Conflict/);
    expect(status.lastError?.message).toMatch(/deleteWebhook/);
  });

  it("backs off on other HTTP errors and honours 429 retry_after", async () => {
    const h = setup({ replies: [{ ok: false, status: 502, body: null }, { ok: false, status: 429, body: { parameters: { retry_after: 7 } } }] });
    await h.run();
    expect(h.sleeps).toEqual([1_000, 7_000]);
  });

  it("stops on 401 and records the error", async () => {
    const h = setup({ replies: [{ ok: false, status: 401, body: { description: "Unauthorized" } }] });
    h.poller.start();
    await vi.waitFor(() => expect(h.poller.status().running).toBe(false));
    expect(h.requests).toHaveLength(1);
    expect(h.poller.status().lastError?.message).toMatch(/401/);
    await h.poller.stop();
  });

  it("does nothing while the bot isn't configured and re-checks each minute", async () => {
    let checks = 0;
    const h = setup({
      replies: [ok([])],
      configured: () => {
        checks += 1;
        return checks > 2;
      },
    });
    await h.run();
    expect(h.sleeps.slice(0, 2)).toEqual([UNCONFIGURED_RECHECK_MS, UNCONFIGURED_RECHECK_MS]);
    expect(h.requests[0].method).toBe("getUpdates");
  });

  it("stop() aborts the in-flight request and ends the loop", async () => {
    let signal: AbortSignal | undefined;
    const h = setup();
    const inflight = vi.fn((_m: string, _b: unknown, opts?: { signal?: AbortSignal }) => {
      signal = opts?.signal;
      return new Promise<TelegramResponse>((_resolve, reject) => {
        opts?.signal?.addEventListener("abort", () => reject(new Error("Telegram request aborted")));
      });
    });
    h.telegram.api().request = inflight;
    h.poller.start();
    expect(h.poller.status().running).toBe(true);
    await vi.waitFor(() => expect(inflight).toHaveBeenCalled());
    await h.poller.stop();
    expect(signal?.aborted).toBe(true);
    expect(h.poller.status()).toMatchObject({ running: false, lastError: null });
    expect(inflight).toHaveBeenCalledTimes(1);
  });

  it("start() is idempotent", async () => {
    const h = setup();
    h.poller.start();
    h.poller.start();
    await vi.waitFor(() => expect(h.requests.length).toBeGreaterThan(0));
    await h.poller.stop();
    expect(h.requests).toHaveLength(1);
  });
});

describe("syncAck (web acks)", () => {
  it("a web ack via onAck marks every linked Telegram message", async () => {
    const h = setup();
    h.seed(100, ["e1", "e2"]);
    h.store.linkTelegramMessage({ chatId: CHAT, messageId: 200, eventIds: ["e1"], sentAt: NOW });
    const pending: Promise<void>[] = [];
    h.engine.onAck((e) => pending.push(h.poller.syncAck(e)));
    h.engine.ack("e1", { by: "alice", source: "web" });
    await Promise.all(pending);
    expect(h.telegram.markAcknowledged).toHaveBeenCalledWith(CHAT, 100, ["ACK alert e1 by alice"], ["e2"]);
    expect(h.telegram.markAcknowledged).toHaveBeenCalledWith(CHAT, 200, ["ACK by alice"], []);
  });

  /**
   * A message model like the notifier's: reads the last text synchronously, awaits the HTTP edit, then writes back.
   * The first edit stays in flight until `releaseFirst()`, so unserialised edits would finish out of order.
   */
  function racyMessage(h: ReturnType<typeof setup>) {
    const message = { lines: [] as string[], buttons: ["e1", "e2", "e3"] };
    let calls = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => (releaseFirst = resolve));
    h.telegram.markAcknowledged.mockImplementation(async (_chatId, _messageId, lines, remaining) => {
      const base = message.lines;
      if (calls++ === 0) await firstGate;
      else await new Promise((resolve) => setTimeout(resolve, 1));
      message.lines = [...base, ...lines];
      message.buttons = remaining;
      return true;
    });
    return { message, releaseFirst };
  }

  it("serialises concurrent web acks on one message: both lines kept, no stale button", async () => {
    const h = setup();
    h.seed(100, ["e1", "e2", "e3"]);
    const { message, releaseFirst } = racyMessage(h);
    const pending: Promise<void>[] = [];
    h.engine.onAck((e) => pending.push(h.poller.syncAck(e)));
    h.engine.ack("e1", { by: "alice", source: "web" });
    h.engine.ack("e2", { by: "bob", source: "web" });
    await new Promise((resolve) => setTimeout(resolve, 10)); // let an unserialised second edit finish first
    releaseFirst();
    await Promise.all(pending);
    expect(message.lines).toEqual(["ACK alert e1 by alice", "ACK alert e2 by bob"]);
    expect(message.buttons).toEqual(["e3"]);
    expect((h.poller as unknown as { edits: Map<string, unknown> }).edits.size).toBe(0);
  });

  it("serialises a web ack with a poller edit of the same message", async () => {
    let releasePoll!: () => void;
    const h = setup({ replies: [ok([]), () => new Promise<TelegramResponse>((resolve) => (releasePoll = () => resolve(ok([tap(5, "ack:e1")]))))] });
    h.seed(100, ["e1", "e2", "e3"]);
    const { message, releaseFirst } = racyMessage(h);
    const pending: Promise<void>[] = [];
    h.engine.onAck((e) => pending.push(h.poller.syncAck(e)));
    h.poller.start();
    await vi.waitFor(() => expect(releasePoll).toBeTypeOf("function"));
    releasePoll();
    // The poller's (slow) edit is in flight when the web ack comes in.
    await vi.waitFor(() => expect(h.telegram.markAcknowledged).toHaveBeenCalledTimes(1));
    h.engine.ack("e2", { by: "bob", source: "web" });
    await new Promise((resolve) => setTimeout(resolve, 10)); // let an unserialised web edit finish first
    releaseFirst();
    await Promise.all(pending);
    await vi.waitFor(() => expect(message.lines).toHaveLength(2));
    expect(message.lines).toEqual(["ACK alert e1 by @george", "ACK alert e2 by bob"]);
    expect(message.buttons).toEqual(["e3"]);
    await h.poller.stop();
  });

  it("an edit that throws does not block later edits of the message", async () => {
    const h = setup();
    h.seed(100, ["e1", "e2"]);
    h.telegram.markAcknowledged.mockImplementationOnce(async () => {
      throw new Error("edit exploded");
    });
    const pending: Promise<void>[] = [];
    h.engine.onAck((e) => pending.push(h.poller.syncAck(e)));
    h.engine.ack("e1", { by: "alice", source: "web" });
    h.engine.ack("e2", { by: "bob", source: "web" });
    await Promise.all(pending);
    expect(h.telegram.markAcknowledged).toHaveBeenCalledTimes(2);
    expect(h.telegram.markAcknowledged).toHaveBeenLastCalledWith(CHAT, 100, ["ACK alert e2 by bob"], []);
    expect(h.logs.some((l) => l.includes("edit exploded"))).toBe(true);
  });

  it("skips Telegram acks (the poller already edited the message)", async () => {
    const h = setup();
    h.seed(100, ["e1"]);
    const result = h.engine.ack("e1", { by: "@george", source: "telegram" });
    expect(result.ok).toBe(true);
    if (result.ok) await h.poller.syncAck(result.event);
    expect(h.telegram.markAcknowledged).not.toHaveBeenCalled();
  });

  it("never throws when the store is unavailable", async () => {
    const telegram = { api: () => ({}) as TelegramBotApi, answerCallback: vi.fn(), markAcknowledged: vi.fn(), ackLine: () => "" };
    const logs: string[] = [];
    const poller = new TelegramUpdatePoller({
      telegram,
      ack: () => ({ ok: false, error: "store-unavailable" }),
      store: () => {
        throw new Error("disk full");
      },
      log: (m) => logs.push(m),
    });
    await expect(poller.syncAck({ ...event("e1"), ackedAt: NOW, ackedBy: "alice", ackSource: "web", test: false })).resolves.toBeUndefined();
    expect(telegram.markAcknowledged).not.toHaveBeenCalled();
    expect(logs[0]).toContain("disk full");
  });
});

describe("helpers and status", () => {
  it("parses TELEGRAM_ALLOWED_USER_IDS", () => {
    expect(parseAllowedUserIds(undefined)).toBeNull();
    expect(parseAllowedUserIds("  ")).toBeNull();
    expect([...parseAllowedUserIds("1, 2 ,x")!]).toEqual(["1", "2"]);
    expect(parseAllowedUserIds("x")!.size).toBe(0);
  });

  it("names the acker", () => {
    expect(ackerName({ id: 1, username: "g", first_name: "G" })).toBe("@g");
    expect(ackerName({ id: 1, first_name: "G" })).toBe("G");
    expect(ackerName({ id: 1 })).toBe("1");
  });

  it("the notifier's status includes the poller's, without the token", async () => {
    const token = "123456:SECRET-token";
    const fetchMock = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
    });
    const notifier = new TelegramNotifier({ env: { TELEGRAM_BOT_TOKEN: token, TELEGRAM_CHAT_ID: CHAT }, fetch: fetchMock as unknown as typeof fetch, log: () => {} });
    expect(notifier.status().updates).toBeUndefined();
    const poller = new TelegramUpdatePoller({ telegram: notifier, ack: () => ({ ok: false, error: "not-found" }), store: () => null, sleep: async () => {}, log: () => {} });
    notifier.setUpdatesStatus(() => poller.status());
    poller.start();
    await vi.waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2));
    await poller.stop();
    const status = notifier.status();
    expect(status.updates).toMatchObject({ running: false, lastError: null });
    expect(status.updates!.lastPollAt).not.toBeNull();
    expect(JSON.stringify(status)).not.toContain("SECRET");
  });
});
