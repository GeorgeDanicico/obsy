import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createScheduler } from "./scheduler";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse("2026-11-27T12:00:00.000Z"));
});
afterEach(() => vi.useRealTimers());

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

describe("scheduler", () => {
  it("never runs two runs of the same job at once and counts the skipped ticks", async () => {
    const scheduler = createScheduler({ log: () => {} });
    let active = 0;
    let maxActive = 0;
    let gate = deferred();
    const job = vi.fn(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await gate.promise;
      active -= 1;
    });
    scheduler.add("slow", 1000, job);
    scheduler.start();

    await vi.advanceTimersByTimeAsync(1000);
    expect(job).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3000); // three more ticks while the first run is stuck
    expect(job).toHaveBeenCalledTimes(1);
    expect(scheduler.status().slow).toMatchObject({ running: true, skipped: 3 });

    // A manual run joins the one in progress.
    const joined = scheduler.run("slow");
    expect(joined).toBe(scheduler.inFlight("slow"));
    gate.resolve();
    await joined;
    gate = deferred();
    gate.resolve();
    await vi.advanceTimersByTimeAsync(1000);
    expect(job).toHaveBeenCalledTimes(2);
    expect(maxActive).toBe(1);
    expect(scheduler.status().slow).toMatchObject({ running: false, runs: 2 });
    scheduler.stop();
  });

  it("isolates errors: a failing job keeps its schedule, other jobs keep running, and it logs at most once a minute", async () => {
    const log = vi.fn();
    const scheduler = createScheduler({ log });
    let failing = true;
    const bad = vi.fn(() => {
      if (failing) throw new Error("boom");
    });
    const good = vi.fn();
    scheduler.add("bad", 15_000, bad);
    scheduler.add("good", 15_000, good);
    scheduler.start();

    await vi.advanceTimersByTimeAsync(15_000 * 8); // 2 minutes
    expect(bad).toHaveBeenCalledTimes(8);
    expect(good).toHaveBeenCalledTimes(8);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[0][0]).toContain('"bad" failed: boom');
    expect(log.mock.calls[1][0]).toContain("3 more failures");
    expect(scheduler.status().bad).toMatchObject({ failures: 8, lastError: { message: "boom" }, lastSuccessAt: null });

    failing = false;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(scheduler.status().bad.lastError).toBeNull();
    expect(scheduler.status().bad.lastSuccessAt).not.toBeNull();
    scheduler.stop();
  });

  it("a manual run never rejects, even when the job throws", async () => {
    const scheduler = createScheduler({ log: () => {} });
    scheduler.add("x", 1000, async () => {
      throw new Error("nope");
    });
    await expect(scheduler.run("x")).resolves.toBeUndefined();
    expect(scheduler.status().x.lastError?.message).toBe("nope");
  });

  it("unrefs its timers and stops them", () => {
    const handles: { unref: ReturnType<typeof vi.fn> }[] = [];
    const clearInterval = vi.fn();
    const scheduler = createScheduler({
      timers: {
        setInterval: () => {
          const handle = { unref: vi.fn() };
          handles.push(handle);
          return handle;
        },
        clearInterval,
      },
    });
    scheduler.add("a", 1000, () => {});
    scheduler.add("b", 2000, () => {});
    scheduler.start();
    scheduler.start(); // idempotent
    expect(handles).toHaveLength(2);
    expect(handles.every((handle) => handle.unref.mock.calls.length === 1)).toBe(true);
    scheduler.stop();
    expect(clearInterval).toHaveBeenCalledTimes(2);
  });
});
