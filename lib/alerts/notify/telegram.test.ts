import { describe, expect, it, vi } from "vitest";

import type { AlertNotification } from "../types";
import { TelegramNotifier, type TelegramNotifierOptions } from "./telegram";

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
});
