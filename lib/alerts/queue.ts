// The notification queue: groups notifications made within a 10 s window into one `deliver(batch)` call
// per notifier, retries a failed delivery with backoff (at most 3 times), and never blocks the engine.

import type { AlertNotification, Notifier } from "./types";

export const GROUP_WINDOW_MS = 10_000;
export const RETRY_DELAYS_MS: readonly number[] = [5_000, 30_000, 120_000];

export type QueueTimers = {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
};

const defaultTimers: QueueTimers = {
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms);
    handle.unref?.();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export type DeliveryResult = { notifier: string; ok: boolean; error?: string };

export type QueueStatus = {
  /** Notifications waiting for the grouping window to close. */
  waiting: number;
  /** Batches being delivered or waiting for a retry. */
  inFlight: number;
  delivered: number;
  failed: number;
  lastDeliveredAt: string | null;
  lastError: { notifier: string; message: string; at: string } | null;
};

export type NotificationQueueOptions = {
  notifiers: readonly Notifier[];
  windowMs?: number;
  retryDelaysMs?: readonly number[];
  timers?: QueueTimers;
  now?: () => number;
  log?: (message: string) => void;
};

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 500);

export function createNotificationQueue(options: NotificationQueueOptions) {
  const windowMs = options.windowMs ?? GROUP_WINDOW_MS;
  const retryDelays = options.retryDelaysMs ?? RETRY_DELAYS_MS;
  const timers = options.timers ?? defaultTimers;
  const now = options.now ?? Date.now;
  const log = options.log ?? ((message: string) => console.error(`[obsy] ${message}`));
  let notifiers = [...options.notifiers];

  let waiting: AlertNotification[] = [];
  let windowTimer: unknown = null;
  let inFlight = 0;
  let delivered = 0;
  let failed = 0;
  let lastDeliveredAt: number | null = null;
  let lastError: QueueStatus["lastError"] = null;
  const settled = new Set<Promise<void>>();

  const sleep = (ms: number) => new Promise<void>((resolve) => timers.setTimeout(resolve, ms));

  /** One notifier, one batch: the first attempt plus up to `retryDelays.length` retries. */
  async function deliverWithRetry(notifier: Notifier, batch: readonly AlertNotification[], retries: readonly number[]): Promise<DeliveryResult> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await notifier.deliver(batch);
        delivered += 1;
        lastDeliveredAt = now();
        return { notifier: notifier.name, ok: true };
      } catch (error) {
        const message = messageOf(error);
        lastError = { notifier: notifier.name, message, at: new Date(now()).toISOString() };
        if (attempt >= retries.length) {
          failed += 1;
          log(`alert notifier "${notifier.name}" failed ${attempt + 1}× and gave up on ${batch.length} notification(s): ${message}`);
          return { notifier: notifier.name, ok: false, error: message };
        }
        await sleep(retries[attempt]);
      }
    }
  }

  function send(batch: readonly AlertNotification[]) {
    for (const notifier of notifiers) {
      inFlight += 1;
      const run = deliverWithRetry(notifier, batch, retryDelays).then(
        () => {},
        () => {},
      );
      const tracked = run.finally(() => {
        inFlight -= 1;
        settled.delete(tracked);
      });
      settled.add(tracked);
    }
  }

  function closeWindow() {
    windowTimer = null;
    const batch = waiting;
    waiting = [];
    if (batch.length) send(batch);
  }

  return {
    /** Adds a notification; the first one opens a 10 s window, and everything pushed before it closes goes in one batch. */
    push(notification: AlertNotification) {
      waiting.push(notification);
      if (windowTimer === null) windowTimer = timers.setTimeout(closeWindow, windowMs);
    },
    /** Closes the window now and waits for every delivery (and its retries) to finish. Tests and shutdown. */
    async flush() {
      if (windowTimer !== null) {
        timers.clearTimeout(windowTimer);
        closeWindow();
      }
      while (settled.size) await Promise.all([...settled]);
    },
    /** Delivers a batch straight away, outside the window, with a single attempt per notifier (test notifications). */
    async deliverNow(batch: readonly AlertNotification[]): Promise<DeliveryResult[]> {
      return Promise.all(notifiers.map((notifier) => deliverWithRetry(notifier, batch, [])));
    },
    setNotifiers(next: readonly Notifier[]) {
      notifiers = [...next];
    },
    notifierNames: () => notifiers.map((notifier) => notifier.name),
    status(): QueueStatus {
      return {
        waiting: waiting.length,
        inFlight,
        delivered,
        failed,
        lastDeliveredAt: lastDeliveredAt === null ? null : new Date(lastDeliveredAt).toISOString(),
        lastError,
      };
    },
  };
}

export type NotificationQueue = ReturnType<typeof createNotificationQueue>;
