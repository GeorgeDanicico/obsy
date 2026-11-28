import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LogNotifier, formatNotificationLine } from "./notify/log";
import { createNotificationQueue } from "./queue";
import { RecordingNotifier, T0 } from "./testing";
import type { AlertNotification } from "./types";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(() => {
  vi.useRealTimers();
});

const note = (ruleId: string, kind: AlertNotification["kind"] = "firing"): AlertNotification => ({
  kind,
  severity: "critical",
  ruleId,
  ruleName: ruleId,
  target: "host",
  targetLabel: "Host (vps)",
  metric: "host.memory.percent",
  value: 95,
  threshold: 90,
  comparison: "above",
  unit: "%",
  message: `${ruleId} message`,
  startedAt: T0 - 240_000,
  at: T0,
  durationMs: 240_000,
  eventId: `e-${ruleId}`,
  link: "/host",
});

describe("notification queue", () => {
  it("groups notifications made within 10 s into one batch", async () => {
    const notifier = new RecordingNotifier();
    const queue = createNotificationQueue({ notifiers: [notifier], log: () => {} });
    queue.push(note("a"));
    await vi.advanceTimersByTimeAsync(9_000);
    queue.push(note("b"));
    expect(queue.status().waiting).toBe(2);
    expect(notifier.batches).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(notifier.batches.map((batch) => batch.map((n) => n.ruleId))).toEqual([["a", "b"]]);
    queue.push(note("c"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(notifier.batches.map((batch) => batch.map((n) => n.ruleId))).toEqual([["a", "b"], ["c"]]);
    expect(queue.status()).toMatchObject({ waiting: 0, inFlight: 0, delivered: 2, failed: 0 });
  });

  it("retries a failed delivery with backoff, at most 3 times, without holding up new batches", async () => {
    const flaky = new RecordingNotifier("flaky");
    flaky.failuresLeft = 2;
    const logs: string[] = [];
    const queue = createNotificationQueue({ notifiers: [flaky], log: (m) => logs.push(m), retryDelaysMs: [5_000, 30_000, 120_000] });
    queue.push(note("a"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(flaky.attempts).toBe(1);
    expect(queue.status()).toMatchObject({ inFlight: 1, lastError: { notifier: "flaky", message: "send failed" } });
    queue.push(note("b"));
    await vi.advanceTimersByTimeAsync(5_000); // retry 1 of "a" (fails), "b" window still open
    expect(flaky.attempts).toBe(2);
    await vi.advanceTimersByTimeAsync(5_000); // "b" goes out
    expect(flaky.batches.map((batch) => batch[0].ruleId)).toEqual(["b"]);
    await vi.advanceTimersByTimeAsync(30_000); // retry 2 of "a" succeeds
    expect(flaky.batches.map((batch) => batch[0].ruleId)).toEqual(["b", "a"]);
    expect(queue.status()).toMatchObject({ inFlight: 0, delivered: 2, failed: 0 });
    expect(logs).toEqual([]);
  });

  it("gives up after 3 retries and logs once; other notifiers are unaffected", async () => {
    const broken = new RecordingNotifier("broken");
    broken.failuresLeft = 100;
    const ok = new RecordingNotifier("ok");
    const logs: string[] = [];
    const queue = createNotificationQueue({ notifiers: [broken, ok], log: (m) => logs.push(m) });
    queue.push(note("a"));
    await vi.advanceTimersByTimeAsync(10_000 + 5_000 + 30_000 + 120_000 + 1);
    expect(broken.attempts).toBe(4);
    expect(ok.batches).toHaveLength(1);
    expect(queue.status()).toMatchObject({ inFlight: 0, delivered: 1, failed: 1 });
    expect(logs).toEqual([expect.stringContaining('alert notifier "broken" failed 4× and gave up on 1 notification(s): send failed')]);
  });

  it("flush closes the window and waits for deliveries", async () => {
    const notifier = new RecordingNotifier();
    const queue = createNotificationQueue({ notifiers: [notifier] });
    queue.push(note("a"));
    await queue.flush();
    expect(notifier.batches).toHaveLength(1);
  });
});

describe("LogNotifier", () => {
  it("writes one line per notification", async () => {
    const lines: string[] = [];
    await new LogNotifier((line) => lines.push(line)).deliver([note("host-memory"), note("host-memory", "resolved")]);
    expect(lines).toEqual([
      "[obsy] alert batch (2)",
      "[obsy]   FIRING · critical · host-memory@host · host-memory message · event e-host-memory · /host",
      "[obsy]   RESOLVED · critical · host-memory@host · host-memory message · lasted 4 min · event e-host-memory · /host",
    ]);
    expect(formatNotificationLine({ ...note("x", "reminder"), test: true, durationMs: 6 * 3_600_000 + 60_000 })).toContain("TEST REMINDER · critical · x@host · x message · firing for 6 h 1 min");
  });
});
