import { describe, expect, it, vi } from "vitest";

import type { AlertNotification } from "../types";
import { MAX_REMEMBERED_MESSAGES, TelegramNotifier, type SentMessage, type TelegramMessageLog, type TelegramNotifierOptions } from "./telegram";

const TOKEN = "123456:SECRET-token_abc";
const env = { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: "-1004321", OBSY_TIMEZONE: "UTC" };
const T = Date.parse("2026-11-28T12:00:00.000Z");
const n = (over: Partial<AlertNotification> = {}): AlertNotification => ({
  kind: "firing", severity: "warning", ruleId: "host-cpu", ruleName: "Host CPU", target: "host", targetLabel: "Host (vps)",
  metric: "host.cpu.percent", value: 95, threshold: 90, comparison: "above", unit: "%", message: "Host (vps): CPU is 95 % (above 90 %)",
  startedAt: T, at: T, durationMs: 0, eventId: "e", link: "/host", ...over,
});
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const settings = (over = {}) => async () => ({ enabled: true, notifyResolved: true, quietHours: null, repeat: null, ...over });

function make(fetchFn: typeof fetch, extra: Partial<TelegramNotifierOptions> = {}) {
  const timers: { fn: () => void; ms: number }[] = [];
  const notifier = new TelegramNotifier({
    fetch: fetchFn, env, hostname: "vps", now: () => T, sleep: async () => {}, channel: settings(), log: () => {},
    setTimer: (fn, ms) => (timers.push({ fn, ms }), timers.length), clearTimer: () => {}, ...extra,
  });
  return { notifier, timers };
}
const okFetch = () => vi.fn(async () => json(200, { ok: true, result: {} })) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
const bodies = (f: ReturnType<typeof vi.fn>) => f.mock.calls.map((c) => JSON.parse((c[1] as RequestInit).body as string));

describe("TelegramNotifier", () => {
  it("posts to sendMessage with the documented payload", async () => {
    const f = okFetch();
    const { notifier } = make(f);
    await notifier.deliver([n()]);
    expect(f.mock.calls[0][0]).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(bodies(f)[0]).toMatchObject({ chat_id: "-1004321", parse_mode: "HTML", disable_web_page_preview: true });
    expect(notifier.status()).toMatchObject({ configured: true, enabled: true, chatIdMasked: "…4321", heldCount: 0, lastError: null });
    expect(notifier.status().lastSentAt).not.toBeNull();
  });

  it("is skipped (logged once) when env is missing", async () => {
    const f = okFetch();
    const log = vi.fn();
    const { notifier } = make(f, { env: {}, log });
    await notifier.deliver([n()]);
    await notifier.deliver([n()]);
    expect(f).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
    expect(notifier.status()).toMatchObject({ configured: false, chatIdMasked: null });
  });

  it("is skipped when the channel is disabled", async () => {
    const f = okFetch();
    const { notifier } = make(f, { channel: settings({ enabled: false }) });
    await notifier.deliver([n({ severity: "critical" })]);
    expect(f).not.toHaveBeenCalled();
    expect(notifier.status().enabled).toBe(false);
  });

  it("waits retry_after on 429 and retries once", async () => {
    const sleep = vi.fn(async () => {});
    const f = vi.fn().mockResolvedValueOnce(json(429, { ok: false, parameters: { retry_after: 7 } })).mockResolvedValueOnce(json(200, { ok: true })) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
    const { notifier } = make(f, { sleep });
    await notifier.deliver([n()]);
    expect(sleep).toHaveBeenCalledWith(7000);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it("throws on a huge retry_after instead of sleeping", async () => {
    const sleep = vi.fn(async () => {});
    const f = vi.fn(async () => json(429, { ok: false, parameters: { retry_after: 900 } })) as unknown as typeof fetch;
    const { notifier } = make(f, { sleep });
    await expect(notifier.deliver([n()])).rejects.toThrow(/retry after 900 s/);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("401: readable lastError, no throw and no retry for regular alerts; throws for tests", async () => {
    const f = vi.fn(async () => json(401, { ok: false, description: "Unauthorized" })) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
    const { notifier } = make(f);
    await expect(notifier.deliver([n()])).resolves.toBeUndefined();
    expect(f).toHaveBeenCalledTimes(1);
    expect(notifier.status().lastError?.message).toBe("Telegram rejected the bot token (401 Unauthorized): check TELEGRAM_BOT_TOKEN in secrets.env");
    await expect(notifier.deliver([n({ test: true })])).rejects.toThrow(/bot token/);
  });

  it("5xx throws so the queue retries", async () => {
    const f = vi.fn(async () => json(502, { ok: false })) as unknown as typeof fetch;
    const { notifier } = make(f);
    await expect(notifier.deliver([n()])).rejects.toThrow(/502/);
  });

  it("scrubs the token from network errors", async () => {
    const f = vi.fn(async (url: string) => { throw new TypeError(`fetch failed for ${url}`); }) as unknown as typeof fetch;
    const { notifier } = make(f);
    const error = await notifier.deliver([n()]).catch((e: Error) => e);
    expect((error as Error).message).not.toContain("SECRET");
    expect((error as Error).message).toContain("bot***");
    expect(JSON.stringify(notifier.status())).not.toContain("SECRET");
  });

  it("times out via AbortController", async () => {
    const f = vi.fn((_url: string, init: RequestInit) => new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted"))))) as unknown as typeof fetch;
    const { notifier } = make(f, { timeoutMs: 20 });
    await expect(notifier.deliver([n()])).rejects.toThrow(/timed out/);
  });

  it("verify returns the bot username", async () => {
    const f = vi.fn(async () => json(200, { ok: true, result: { username: "obsy_bot" } })) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
    const { notifier } = make(f);
    expect(await notifier.verify()).toEqual({ ok: true, username: "obsy_bot" });
    expect(String(f.mock.calls[0][0])).toContain("/getMe");
  });

  it("honours OBSY_TELEGRAM_API_BASE", async () => {
    const f = okFetch();
    const { notifier } = make(f, { env: { ...env, OBSY_TELEGRAM_API_BASE: "http://127.0.0.1:3994/" } });
    await notifier.deliver([n()]);
    expect(f.mock.calls[0][0]).toBe(`http://127.0.0.1:3994/bot${TOKEN}/sendMessage`);
  });

  describe("quiet hours", () => {
    const quiet = settings({ quietHours: { from: "11:00", to: "13:00" } }); // T=12:00 UTC is inside
    it("holds warnings, sends critical immediately", async () => {
      const f = okFetch();
      const { notifier, timers } = make(f, { channel: quiet });
      await notifier.deliver([n()]);
      expect(f).not.toHaveBeenCalled();
      expect(notifier.status().heldCount).toBe(1);
      await notifier.deliver([n({ severity: "critical", ruleId: "c" })]);
      expect(f).toHaveBeenCalledTimes(1);
      expect(bodies(f)[0].text).toContain("CRITICAL");
      expect(timers[0].ms).toBe(30 * 60_000); // re-checked every 30 min until the window ends
    });

    it("holds every AI event raised without a dedupeKey, not only the last (they share rule and target)", async () => {
      const { notifier } = make(okFetch(), { channel: quiet });
      const ai = (eventId: string, ruleName: string) => n({ eventId, ruleId: "ai", source: "ai", target: "host", targetLabel: "Host", ruleName, message: ruleName });
      await notifier.deliver([ai("ai-1", "Disk trend")]);
      await notifier.deliver([ai("ai-2", "Memory creep")]);
      expect(notifier.status().heldCount).toBe(2);
      await notifier.deliver([{ ...ai("ai-1", "Disk trend"), kind: "resolved" }]);
      expect(notifier.status().heldCount).toBe(1);
    });

    it("sends one summary at the end of the window (timer) and drops resolved ones into one line", async () => {
      const f = okFetch();
      let now = T;
      let channel = quiet;
      const { notifier, timers } = make(f, { channel: (...a) => channel(...a), now: () => now });
      await notifier.deliver([n(), n({ ruleId: "other", targetLabel: "Wiki" })]);
      await notifier.deliver([n({ kind: "resolved", ruleId: "other", targetLabel: "Wiki", ruleName: "Slow" })]);
      expect(notifier.status().heldCount).toBe(1);
      now = T + 3_600_000;
      channel = settings();
      timers[0].fn();
      await vi.waitFor(() => expect(f).toHaveBeenCalledTimes(1));
      const text = bodies(f)[0].text as string;
      expect(text).toContain("Quiet hours ended");
      expect(text).toContain("Host (vps): Host CPU");
      expect(text).toContain("Resolved overnight (1): Wiki (Slow)");
      expect(notifier.status().heldCount).toBe(0);
    });

    it("flushes the summary before the next delivery after the window", async () => {
      const f = okFetch();
      let now = T;
      let channel = quiet;
      const { notifier } = make(f, { channel: (...a) => channel(...a), now: () => now });
      await notifier.deliver([n()]);
      now = T + 3_600_000;
      channel = settings({ quietHours: { from: "11:00", to: "13:00" } });
      await notifier.deliver([n({ severity: "critical", ruleId: "c" })]);
      expect(f).toHaveBeenCalledTimes(2);
      expect(bodies(f)[0].text).toContain("Quiet hours ended");
    });

    it("bounds held items to 100", async () => {
      const { notifier } = make(okFetch(), { channel: quiet });
      await notifier.deliver(Array.from({ length: 150 }, (_, i) => n({ target: `t${i}` })));
      expect(notifier.status().heldCount).toBe(100);
    });

    it("ends on time on the night Europe/Berlin springs forward (the timer is re-armed, never slept through)", async () => {
      const f = okFetch();
      let now = Date.parse("2027-03-27T22:00:00Z"); // 23:00 CET; at 02:00 the clocks jump to 03:00 CEST
      const { notifier, timers } = make(f, {
        env: { ...env, OBSY_TIMEZONE: "Europe/Berlin" },
        channel: settings({ quietHours: { from: "23:00", to: "07:00" } }),
        now: () => now,
      });
      await notifier.deliver([n()]);
      // Follow the timers the notifier arms; the summary must go out at 07:00 CEST = 05:00Z, not an hour late.
      for (let i = 0; i < 20 && f.mock.calls.length === 0; i += 1) {
        const timer = timers[timers.length - 1];
        now += timer.ms;
        timer.fn();
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      expect(f).toHaveBeenCalledTimes(1);
      expect(new Date(now).toISOString()).toBe("2027-03-28T05:00:00.000Z");
    });

    it("wraps around midnight (23:00-07:00)", async () => {
      const f = okFetch();
      const { notifier } = make(f, { channel: settings({ quietHours: { from: "23:00", to: "07:00" } }), now: () => Date.parse("2026-11-28T02:00:00Z") });
      await notifier.deliver([n()]);
      expect(f).not.toHaveBeenCalled();
    });
  });

  describe("ack buttons and message links", () => {
    const E1 = "0123456789abcdef0123";
    const E2 = "abcdefabcdefabcdef01";
    const sentFetch = (firstId = 100) => {
      let id = firstId;
      return vi.fn(async (url: string) => (String(url).endsWith("/sendMessage") ? json(200, { ok: true, result: { message_id: id++ } }) : json(200, { ok: true, result: true }))) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
    };
    const fakeLog = (linked: { chatId: string; messageId: number }[] = []) => {
      const log = { link: vi.fn(), forEvent: vi.fn(() => linked) } satisfies TelegramMessageLog;
      return log;
    };
    const keyboardOf = (body: { reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] } }) => body.reply_markup?.inline_keyboard;

    it("one Ack button for a single firing alert, no Ack all; links the returned message id", async () => {
      const f = sentFetch(100);
      const messages = fakeLog();
      const { notifier } = make(f, { messages });
      await notifier.deliver([n({ eventId: E1 })]);
      expect(keyboardOf(bodies(f)[0])).toEqual([[{ text: "✅ Ack Host (vps): Host CPU", callback_data: `ack:${E1}` }]]);
      expect(messages.link).toHaveBeenCalledWith("-1004321", 100, [E1], T);
      expect(bodies(f)[0].reply_parameters).toBeUndefined();
    });

    it("2+ firing alerts: one row each (deduplicated, firing and reminder) plus Ack all; resolved items get none", async () => {
      const f = sentFetch(7);
      const messages = fakeLog();
      const { notifier } = make(f, { messages });
      await notifier.deliver([
        n({ eventId: E1 }),
        n({ eventId: E1, kind: "reminder" }),
        n({ eventId: E2, kind: "reminder", ruleId: "r2", targetLabel: "A very very long service name that goes on and on" }),
        n({ eventId: "test-0123456789ab", kind: "resolved", ruleId: "r3" }),
      ]);
      const rows = keyboardOf(bodies(f)[0])!;
      expect(rows.map((r) => r[0].callback_data)).toEqual([`ack:${E1}`, `ack:${E2}`, "ackall"]);
      expect(rows.every((r) => r.length === 1)).toBe(true);
      expect(rows[1][0].text.length).toBeLessThanOrEqual("✅ Ack ".length + 32);
      expect(rows[1][0].text.endsWith("…")).toBe(true);
      for (const r of rows) expect(new TextEncoder().encode(r[0].callback_data).length).toBeLessThanOrEqual(64);
      expect(messages.link).toHaveBeenCalledWith("-1004321", 7, [E1, E2], T);
    });

    it("test notifications get buttons too (test-<12 hex> ids)", async () => {
      const f = sentFetch();
      const messages = fakeLog();
      const { notifier } = make(f, { messages });
      await notifier.deliver([n({ eventId: "test-0123456789ab", test: true })]);
      expect(keyboardOf(bodies(f)[0])).toEqual([[expect.objectContaining({ callback_data: "ack:test-0123456789ab" })]]);
      expect(messages.link).toHaveBeenCalledWith("-1004321", 100, ["test-0123456789ab"], T);
    });

    it("no button for an event id whose callback_data would exceed 64 bytes", async () => {
      const f = sentFetch();
      const messages = fakeLog();
      const { notifier } = make(f, { messages });
      await notifier.deliver([n({ eventId: "x".repeat(61) })]);
      expect(bodies(f)[0].reply_markup).toBeUndefined();
      expect(messages.link).not.toHaveBeenCalled();
    });

    it("resolved-only batch: no keyboard, replies to the most recent linked message in the configured chat", async () => {
      const f = sentFetch();
      const messages = fakeLog([{ chatId: "-1004321", messageId: 40 }, { chatId: "-1004321", messageId: 41 }, { chatId: "999", messageId: 99 }]);
      const { notifier } = make(f, { messages });
      await notifier.deliver([n({ eventId: E1, kind: "resolved" })]);
      expect(messages.forEvent).toHaveBeenCalledWith(E1);
      expect(bodies(f)[0].reply_markup).toBeUndefined();
      expect(bodies(f)[0].reply_parameters).toEqual({ message_id: 41, allow_sending_without_reply: true });
      expect(messages.link).not.toHaveBeenCalled();
    });

    it("resolved-only batch without a linked message (or for several events) is sent without a reply", async () => {
      const f = sentFetch();
      const messages = fakeLog([{ chatId: "999", messageId: 99 }]);
      const { notifier } = make(f, { messages });
      await notifier.deliver([n({ eventId: E1, kind: "resolved" })]);
      expect(bodies(f)[0].reply_parameters).toBeUndefined();
      messages.forEvent.mockReturnValue([{ chatId: "-1004321", messageId: 5 }]);
      await notifier.deliver([n({ eventId: E1, kind: "resolved" }), n({ eventId: E2, kind: "resolved", ruleId: "x" })]);
      expect(bodies(f)[1].reply_parameters).toBeUndefined();
    });

    it("errors from the message log never fail a delivery", async () => {
      const f = sentFetch();
      const log = vi.fn();
      const messages: TelegramMessageLog = { link: () => { throw new Error("db locked"); }, forEvent: () => { throw new Error("db locked"); } };
      const { notifier } = make(f, { messages, log });
      await expect(notifier.deliver([n({ eventId: E1 })])).resolves.toBeUndefined();
      await expect(notifier.deliver([n({ eventId: E1, kind: "resolved" })])).resolves.toBeUndefined();
      expect(f).toHaveBeenCalledTimes(2);
      expect(log.mock.calls.map((c) => c[0]).join("\n")).toMatch(/db locked/);
    });

    it("does not link when Telegram returns no message id or refuses the message", async () => {
      const messages = fakeLog();
      const { notifier } = make(okFetch(), { messages });
      await notifier.deliver([n({ eventId: E1 })]);
      const refused = vi.fn(async () => json(403, { ok: false, description: "Forbidden" })) as unknown as typeof fetch;
      await make(refused, { messages }).notifier.deliver([n({ eventId: E1 })]);
      expect(messages.link).not.toHaveBeenCalled();
    });

    it("caps the buttons of a big batch at 20 + Ack all, but links every firing event", async () => {
      const f = sentFetch(500);
      const messages = fakeLog();
      const { notifier } = make(f, { messages });
      const ids = Array.from({ length: 100 }, (_, i) => i.toString(16).padStart(20, "0"));
      await notifier.deliver(ids.map((eventId, i) => n({ eventId, target: `t${i}` })));
      const rows = keyboardOf(bodies(f)[0])!;
      expect(rows).toHaveLength(21);
      expect(rows[20]).toEqual([{ text: "✅ Ack all", callback_data: "ackall" }]);
      expect(JSON.stringify(bodies(f)[0].reply_markup).length).toBeLessThan(10_000);
      expect(messages.link).toHaveBeenCalledWith("-1004321", 500, ids, T);
    });

    it("a 400 about the keyboard is retried once without it, so the alert is not lost", async () => {
      const f = vi.fn()
        .mockResolvedValueOnce(json(400, { ok: false, description: "Bad Request: reply markup is too long" }))
        .mockResolvedValueOnce(json(200, { ok: true, result: { message_id: 9 } }))
        .mockResolvedValue(json(200, { ok: true, result: true })) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
      const messages = fakeLog();
      const { notifier } = make(f, { messages });
      await notifier.deliver([n({ eventId: E1 }), n({ eventId: E2, ruleId: "r2" })]);
      expect(f).toHaveBeenCalledTimes(2);
      expect(bodies(f)[0].reply_markup).toBeDefined();
      expect(bodies(f)[1].reply_markup).toBeUndefined();
      expect(messages.link).toHaveBeenCalledWith("-1004321", 9, [E1, E2], T);
      // No keyboard was sent, so an edit must not bring one back.
      await notifier.markAcknowledged("-1004321", 9, ["x"], [E2]);
      expect(bodies(f)[2].reply_markup).toBeUndefined();
    });

    it("a 400 unrelated to the keyboard is not retried", async () => {
      const f = vi.fn(async () => json(400, { ok: false, description: "Bad Request: can't parse entities" })) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
      const { notifier } = make(f);
      await notifier.deliver([n({ eventId: E1 })]);
      expect(f).toHaveBeenCalledTimes(1);
    });

    it("the quiet-hours summary carries buttons for its held firing items", async () => {
      const f = sentFetch(300);
      const messages = fakeLog();
      let now = T;
      let channel = settings({ quietHours: { from: "11:00", to: "13:00" } });
      const { notifier, timers } = make(f, { channel: (...a) => channel(...a), now: () => now, messages });
      await notifier.deliver([n({ eventId: E1 }), n({ eventId: E2, ruleId: "other", targetLabel: "Wiki" })]);
      now = T + 3_600_000;
      channel = settings();
      timers[0].fn();
      await vi.waitFor(() => expect(f).toHaveBeenCalledTimes(1));
      expect(keyboardOf(bodies(f)[0])!.map((r) => r[0].callback_data)).toEqual([`ack:${E1}`, `ack:${E2}`, "ackall"]);
      expect(messages.link).toHaveBeenCalledWith("-1004321", 300, [E1, E2], now);
    });

    describe("markAcknowledged", () => {
      const editBodies = (f: ReturnType<typeof vi.fn>, method: string) =>
        f.mock.calls.filter((c) => String(c[0]).endsWith(`/${method}`)).map((c) => JSON.parse((c[1] as RequestInit).body as string));

      it("appends the ack line and keeps only the still-unacked buttons in one editMessageText", async () => {
        const f = sentFetch(100);
        const { notifier } = make(f);
        await notifier.deliver([n({ eventId: E1 }), n({ eventId: E2, ruleId: "r2" })]);
        const original = bodies(f)[0].text as string;
        const line = notifier.ackLine("@george <x>", T, "Host CPU");
        expect(line).toBe("👀 Host CPU acknowledged by @george &lt;x&gt; at 12:00");
        expect(await notifier.markAcknowledged("-1004321", 100, [line], [E2])).toBe(true);
        const [edit] = editBodies(f, "editMessageText");
        // The acked alert's dot turns orange; the other keeps its warning dot.
        const oneAcked = original.replace("\n🟡 ", "\n🟠 ");
        expect(oneAcked).not.toBe(original);
        expect(edit).toMatchObject({ chat_id: "-1004321", message_id: 100, parse_mode: "HTML", text: `${oneAcked}\n${line}` });
        expect(edit.reply_markup.inline_keyboard).toEqual([[expect.objectContaining({ callback_data: `ack:${E2}` })]]);

        // Second ack: builds on the edited text; nothing left → the keyboard goes (editMessageText without reply_markup).
        expect(await notifier.markAcknowledged("-1004321", 100, ["second"], [])).toBe(true);
        const second = editBodies(f, "editMessageText")[1];
        expect(second.text).toBe(`${original.replaceAll("\n🟡 ", "\n🟠 ")}\n${line}\nsecond`);
        expect(second.reply_markup).toBeUndefined();
      });

      it("keeps Ack all only while 2+ remain", async () => {
        const f = sentFetch(100);
        const { notifier } = make(f);
        const E3 = "33333333333333333333";
        await notifier.deliver([n({ eventId: E1 }), n({ eventId: E2, ruleId: "r2" }), n({ eventId: E3, ruleId: "r3" })]);
        await notifier.markAcknowledged("-1004321", 100, ["a"], [E2, E3]);
        expect(editBodies(f, "editMessageText")[0].reply_markup.inline_keyboard.map((r: { callback_data: string }[]) => r[0].callback_data)).toEqual([`ack:${E2}`, `ack:${E3}`, "ackall"]);
      });

      it("a single alert: its headline dot turns orange, also for a test alert (dot on the second line)", async () => {
        const f = sentFetch(100);
        const { notifier } = make(f);
        await notifier.deliver([n({ eventId: E1, severity: "critical" })]);
        await notifier.deliver([n({ eventId: E2, test: true })]);
        await notifier.markAcknowledged("-1004321", 100, ["ack"], []);
        await notifier.markAcknowledged("-1004321", 101, ["ack"], []);
        const [first, second] = editBodies(f, "editMessageText").map((b) => b.text as string);
        expect(first.startsWith("🟠 <b>CRITICAL · Host (vps): Host CPU</b>")).toBe(true);
        expect(first).not.toContain("🔴");
        expect(second.split("\n").slice(0, 2)).toEqual(["🧪 Test from Obsy", "🟠 <b>WARNING · Host (vps): Host CPU</b>"]);
      });

      it("saves the text with the message log and edits from it after a restart", async () => {
        const saved = new Map<string, SentMessage>();
        const messages = {
          link: vi.fn(),
          forEvent: vi.fn(() => []),
          saveText: vi.fn((chatId: string, messageId: number, m: SentMessage) => void saved.set(`${chatId}:${messageId}`, structuredClone(m))),
          text: vi.fn((chatId: string, messageId: number) => saved.get(`${chatId}:${messageId}`) ?? null),
        } satisfies TelegramMessageLog;
        const f = sentFetch(100);
        await make(f, { messages }).notifier.deliver([n({ eventId: E1 }), n({ eventId: E2, ruleId: "r2", severity: "critical", ruleName: "Disk" })]);
        expect(messages.saveText).toHaveBeenCalledTimes(1);
        const original = bodies(f)[0].text as string;

        const restarted = make(f, { messages }).notifier; // empty in-memory cache
        expect(await restarted.markAcknowledged("-1004321", 100, ["ack"], [E1])).toBe(true);
        const [edit] = editBodies(f, "editMessageText");
        expect(edit.text).toBe(`${original.replace("\n🔴 ", "\n🟠 ")}\nack`);
        expect(edit.reply_markup.inline_keyboard).toEqual([[expect.objectContaining({ callback_data: `ack:${E1}` })]]);
        // The edit is saved too, so the next ack builds on it.
        expect(saved.get("-1004321:100")?.html).toBe(edit.text);
      });

      it("without new lines only the keyboard is edited", async () => {
        const f = sentFetch(100);
        const { notifier } = make(f);
        await notifier.deliver([n({ eventId: E1 }), n({ eventId: E2, ruleId: "r2" })]);
        expect(await notifier.markAcknowledged("-1004321", 100, [], [E1, E2])).toBe(true);
        expect(editBodies(f, "editMessageText")).toHaveLength(0);
        expect(editBodies(f, "editMessageReplyMarkup")[0].reply_markup.inline_keyboard.map((r: { callback_data: string }[]) => r[0].callback_data)).toEqual([`ack:${E1}`, `ack:${E2}`, "ackall"]);
      });

      it("treats 'message is not modified' as success", async () => {
        const f = sentFetch(100);
        const { notifier } = make(f);
        await notifier.deliver([n({ eventId: E1 })]);
        f.mockImplementation(async () => json(400, { ok: false, description: "Bad Request: message is not modified: specified new message content and reply markup are exactly the same" }));
        expect(await notifier.markAcknowledged("-1004321", 100, ["x"], [])).toBe(true);
      });

      it("never throws: other errors are logged (token scrubbed) and reported as false", async () => {
        const log = vi.fn();
        const f = sentFetch(100);
        const { notifier } = make(f, { log });
        await notifier.deliver([n({ eventId: E1 })]);
        f.mockImplementation(async () => json(400, { ok: false, description: "Bad Request: message to edit not found" }));
        expect(await notifier.markAcknowledged("-1004321", 100, ["x"], [])).toBe(false);
        f.mockImplementation(async (url: string) => { throw new TypeError(`fetch failed for ${url}`); });
        expect(await notifier.markAcknowledged("-1004321", 100, ["x"], [])).toBe(false);
        expect(log.mock.calls.map((c) => c[0]).join("\n")).not.toContain("SECRET");
      });

      it("unknown message (restart): removes the keyboard only when nothing remains, never edits the text", async () => {
        const f = sentFetch();
        const { notifier } = make(f);
        expect(await notifier.markAcknowledged("-1004321", 555, ["x"], [E1])).toBe(true);
        expect(f).not.toHaveBeenCalled();
        expect(await notifier.markAcknowledged("-1004321", 555, ["x"], [])).toBe(true);
        expect(editBodies(f, "editMessageText")).toHaveLength(0);
        expect(editBodies(f, "editMessageReplyMarkup")).toEqual([{ chat_id: "-1004321", message_id: 555, reply_markup: { inline_keyboard: [] } }]);
      });

      it(`remembers at most ${MAX_REMEMBERED_MESSAGES} messages (oldest forgotten)`, async () => {
        const f = sentFetch(1);
        const { notifier } = make(f);
        for (let i = 0; i < MAX_REMEMBERED_MESSAGES + 1; i += 1) await notifier.deliver([n({ eventId: E1 })]);
        await notifier.markAcknowledged("-1004321", 1, ["x"], []); // evicted: keyboard only
        await notifier.markAcknowledged("-1004321", 2, ["x"], []); // still known: text edit
        expect(editBodies(f, "editMessageReplyMarkup").map((b) => b.message_id)).toEqual([1]);
        expect(editBodies(f, "editMessageText").map((b) => b.message_id)).toEqual([2]);
      });
    });

    it("answerCallback posts answerCallbackQuery and never throws", async () => {
      const f = sentFetch();
      const { notifier } = make(f);
      expect(await notifier.answerCallback("cb1", "Acknowledged")).toBe(true);
      expect(String(f.mock.calls[0][0])).toBe(`https://api.telegram.org/bot${TOKEN}/answerCallbackQuery`);
      expect(bodies(f)[0]).toEqual({ callback_query_id: "cb1", text: "Acknowledged" });
      await notifier.answerCallback("cb3", `${"a".repeat(199)}😀😀`);
      expect(bodies(f)[1].text).toBe(`${"a".repeat(199)}😀`);
      f.mockImplementation(async () => { throw new Error("down"); });
      expect(await notifier.answerCallback("cb2", "x")).toBe(false);
    });

    describe("api()", () => {
      it("reports configuration and the chat id, never the token", () => {
        const api = make(okFetch()).notifier.api();
        expect(api.configured()).toBe(true);
        expect(api.chatId()).toBe("-1004321");
        expect(JSON.stringify(api)).not.toContain("SECRET");
        const missing = make(okFetch(), { env: {} }).notifier.api();
        expect(missing.configured()).toBe(false);
        expect(missing.chatId()).toBeNull();
        return expect(missing.request("getUpdates", {})).rejects.toThrow(/not set/);
      });

      it("request signs the call, passes the body and returns non-ok responses", async () => {
        const f = vi.fn(async () => json(409, { ok: false, description: "Conflict: terminated by other getUpdates request" })) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
        const api = make(f).notifier.api();
        const response = await api.request("getUpdates", { timeout: 25 }, { timeoutMs: 35_000 });
        expect(String(f.mock.calls[0][0])).toBe(`https://api.telegram.org/bot${TOKEN}/getUpdates`);
        expect(bodies(f)[0]).toEqual({ timeout: 25 });
        expect(response).toMatchObject({ ok: false, status: 409 });
        expect(api.describeError(response.status, response.body)).toContain("409");
      });

      it("uses the per-call timeout instead of the default", async () => {
        const f = vi.fn((_url: string, init: RequestInit) => new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted"))))) as unknown as typeof fetch;
        const api = make(f, { timeoutMs: 60_000 }).notifier.api();
        await expect(api.request("getUpdates", {}, { timeoutMs: 20 })).rejects.toThrow(/timed out/);
      });

      it("aborts with the caller's signal (also when already aborted) and scrubs the token from errors", async () => {
        const f = vi.fn((url: string, init: RequestInit) => new Promise((_, reject) => {
          if (init.signal!.aborted) return reject(new Error(`aborted ${url}`));
          init.signal!.addEventListener("abort", () => reject(new Error(`aborted ${url}`)));
        })) as unknown as typeof fetch;
        const api = make(f).notifier.api();
        const controller = new AbortController();
        const pending = api.request("getUpdates", {}, { signal: controller.signal });
        controller.abort();
        await expect(pending).rejects.toThrow("Telegram request aborted");
        await expect(api.request("getUpdates", {}, { signal: controller.signal })).rejects.toThrow("Telegram request aborted");
        const failing = make(vi.fn(async (url: string) => { throw new TypeError(`fetch failed for ${url}`); }) as unknown as typeof fetch).notifier.api();
        const error = await failing.request("getMe").catch((e: Error) => e);
        expect((error as Error).message).not.toContain("SECRET");
      });
    });
  });
});
