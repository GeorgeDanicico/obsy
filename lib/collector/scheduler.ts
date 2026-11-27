// A tiny job scheduler: fixed intervals, never two runs of the same job at once, errors recorded and
// logged at most once a minute per job, timers unref'ed so they never keep the process alive.

export type Timers = {
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (handle: unknown) => void;
};

export const defaultTimers: Timers = {
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

export type JobError = { message: string; at: string };

export type JobStatus = {
  name: string;
  intervalMs: number;
  running: boolean;
  runs: number;
  failures: number;
  /** Ticks skipped because the previous run was still going. */
  skipped: number;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  lastDurationMs: number | null;
  lastSuccessAt: string | null;
  /** The last failure; cleared by the next success. */
  lastError: JobError | null;
};

export const ERROR_LOG_INTERVAL_MS = 60_000;

type Job = {
  name: string;
  intervalMs: number;
  fn: () => unknown | Promise<unknown>;
  inFlight: Promise<void> | null;
  handle: unknown;
  status: JobStatus;
  lastLoggedAt: number | null;
  suppressed: number;
};

export type SchedulerOptions = {
  now?: () => number;
  timers?: Timers;
  log?: (message: string) => void;
};

const iso = (ms: number) => new Date(ms).toISOString();
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 500);

export function createScheduler(options: SchedulerOptions = {}) {
  const now = options.now ?? Date.now;
  const timers = options.timers ?? defaultTimers;
  const log = options.log ?? ((message: string) => console.error(`[obsy] ${message}`));
  const jobs = new Map<string, Job>();
  let started = false;

  function report(job: Job, error: unknown) {
    const at = now();
    const message = messageOf(error);
    job.status.failures += 1;
    job.status.lastError = { message, at: iso(at) };
    if (job.lastLoggedAt === null || at - job.lastLoggedAt >= ERROR_LOG_INTERVAL_MS) {
      const extra = job.suppressed ? ` (${job.suppressed} more failures since the last report)` : "";
      log(`collector job "${job.name}" failed: ${message}${extra}`);
      job.lastLoggedAt = at;
      job.suppressed = 0;
    } else {
      job.suppressed += 1;
    }
  }

  /** Runs a job now, or joins the run in progress. Never rejects. */
  function run(name: string): Promise<void> {
    const job = jobs.get(name);
    if (!job) return Promise.reject(new Error(`unknown job ${name}`));
    if (job.inFlight) return job.inFlight;

    const startedAt = now();
    job.status.running = true;
    job.status.lastStartedAt = iso(startedAt);
    const outcome = (async () => {
      try {
        await job.fn();
        job.status.lastSuccessAt = iso(now());
        job.status.lastError = null;
      } catch (error) {
        report(job, error);
      }
    })();
    // The bookkeeping runs in a `.then`, so always after `inFlight` is set, even when the job throws synchronously.
    job.inFlight = outcome.then(() => {
      const finishedAt = now();
      job.status.runs += 1;
      job.status.running = false;
      job.status.lastFinishedAt = iso(finishedAt);
      job.status.lastDurationMs = finishedAt - startedAt;
      job.inFlight = null;
    });
    return job.inFlight;
  }

  function tick(job: Job) {
    if (job.inFlight) {
      job.status.skipped += 1;
      return;
    }
    void run(job.name);
  }

  function schedule(job: Job) {
    job.handle = timers.setInterval(() => tick(job), job.intervalMs);
    (job.handle as { unref?: () => void } | null)?.unref?.();
  }

  return {
    /** Registers a job. Jobs added after `start()` are scheduled straight away. */
    add(name: string, intervalMs: number, fn: () => unknown | Promise<unknown>) {
      if (jobs.has(name)) throw new Error(`job ${name} already exists`);
      const job: Job = {
        name,
        intervalMs,
        fn,
        inFlight: null,
        handle: null,
        lastLoggedAt: null,
        suppressed: 0,
        status: { name, intervalMs, running: false, runs: 0, failures: 0, skipped: 0, lastStartedAt: null, lastFinishedAt: null, lastDurationMs: null, lastSuccessAt: null, lastError: null },
      };
      jobs.set(name, job);
      if (started) schedule(job);
    },
    start() {
      if (started) return;
      started = true;
      for (const job of jobs.values()) schedule(job);
    },
    stop() {
      started = false;
      for (const job of jobs.values()) {
        if (job.handle !== null) timers.clearInterval(job.handle);
        job.handle = null;
      }
    },
    run,
    /** The run in progress, if any. */
    inFlight: (name: string) => jobs.get(name)?.inFlight ?? null,
    get started() {
      return started;
    },
    status(): Record<string, JobStatus> {
      return Object.fromEntries([...jobs.values()].map((job) => [job.name, { ...job.status, ...(job.status.lastError ? { lastError: { ...job.status.lastError } } : {}) }]));
    },
  };
}

export type Scheduler = ReturnType<typeof createScheduler>;
