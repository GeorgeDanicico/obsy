// The notification queue: groups notifications made within a 10 s window into one `deliver(batch)` call
// per notifier, retries a failed delivery with backoff for about an hour, and never blocks the engine.
// Each notifier gets its batches in order, one at a time: a "resolved" never overtakes the "firing" it
// belongs to, and notifications made while a batch is retried go out with its next attempt.

import type { AlertNotification, Notifier } from "./types";

export const GROUP_WINDOW_MS = 10_000;
/** About an hour in all: a network blip that takes the services down often takes Telegram with it. */
export const RETRY_DELAYS_MS: readonly number[] = [5_000, 30_000, 120_000, 300_000, 600_000, 900_000, 1_800_000];
/** At most this many notifications wait for one notifier; the oldest are dropped beyond it. */
export const MAX_BACKLOG = 200;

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
  /** Notifier deliveries in progress or waiting for a retry. */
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
  /** Per notifier: notifications waiting while an earlier batch is being delivered. */
  const backlogs = new Map<Notifier, { busy: boolean; items: AlertNotification[] }>();

  const sleep = (ms: number) => new Promise<void>((resolve) => timers.setTimeout(resolve, ms));

  function take(notifier: Notifier, into: AlertNotification[]): AlertNotification[] {
    const backlog = backlogs.get(notifier);
    if (!backlog?.items.length) return into;
    const merged = [...into, ...backlog.items.splice(0)];
    if (merged.length > MAX_BACKLOG) {
      log(`alert notifier "${notifier.name}" is behind: dropped the ${merged.length - MAX_BACKLOG} oldest notification(s)`);
      return merged.slice(-MAX_BACKLOG);
    }
    return merged;
  }

  /**
   * One notifier, one batch: the first attempt plus up to `retryDelays.length` retries. With `merge`, notifications
   * that reached this notifier's backlog meanwhile join the batch before each retry.
   */
  async function deliverWithRetry(notifier: Notifier, initial: readonly AlertNotification[], retries: readonly number[], merge = false): Promise<DeliveryResult> {
    let batch = initial;
    for (let attempt = 0; ; attempt += 1) {
      if (merge && attempt > 0) batch = take(notifier, [...batch]);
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
      let backlog = backlogs.get(notifier);
      if (!backlog) backlogs.set(notifier, (backlog = { busy: false, items: [] }));
      backlog.items.push(...batch);
      if (backlog.items.length > MAX_BACKLOG) {
        log(`alert notifier "${notifier.name}" is behind: dropped the ${backlog.items.length - MAX_BACKLOG} oldest notification(s)`);
        backlog.items.splice(0, backlog.items.length - MAX_BACKLOG);
      }
      if (backlog.busy) continue; // goes out after (or with a retry of) the batch in flight
      backlog.busy = true;
      inFlight += 1;
      const run = (async () => {
        try {
          for (let next = take(notifier, []); next.length; next = take(notifier, [])) {
            await deliverWithRetry(notifier, next, retryDelays, true).catch(() => {});
          }
        } finally {
          backlog.busy = false;
        }
      })();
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
      for (const notifier of backlogs.keys()) if (!notifiers.includes(notifier) && !backlogs.get(notifier)!.busy) backlogs.delete(notifier);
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
