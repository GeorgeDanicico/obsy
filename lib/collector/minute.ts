// Folds the 15 s samples of one minute into the 1-minute rows written to SQLite.
// Holds running sums, never the samples: memory stays constant however many samples arrive.

import type { ContainerSample, HostSample } from "../store/types";
import type { AppMetrics, SystemMetrics } from "./snapshot";

export const MINUTE_MS = 60_000;
/** Finished minutes kept while the store is unavailable; older ones are dropped. */
export const MAX_PENDING_MINUTES = 2;

const minuteOf = (ts: number) => Math.floor(ts / MINUTE_MS) * MINUTE_MS;

type HostAcc = {
  count: number;
  cpu: number;
  netRx: number;
  netTx: number;
  load1: number;
  last: SystemMetrics;
};

type ContainerAcc = {
  /** Samples where the container was running with stats; CPU is averaged over these. */
  cpuCount: number;
  cpu: number;
  running: boolean;
  mem: number | null;
  memLimit: number | null;
  restarts: number | null;
};

type Bucket = { minute: number; host?: HostAcc; containers: Map<string, ContainerAcc> };

export type MinuteRows = { ts: number; host: HostSample | null; containers: ContainerSample[] };

function finish(bucket: Bucket): MinuteRows {
  const h = bucket.host;
  const host: HostSample | null = h
    ? {
        ts: bucket.minute,
        cpu: h.cpu / h.count,
        memUsed: h.last.memoryUsedBytes,
        memTotal: h.last.memoryTotalBytes,
        diskUsed: h.last.diskUsedBytes,
        diskTotal: h.last.diskTotalBytes,
        netRx: h.netRx / h.count,
        netTx: h.netTx / h.count,
        load1: h.load1 / h.count,
      }
    : null;
  const containers: ContainerSample[] = [...bucket.containers].map(([container, c]) => ({
    ts: bucket.minute,
    container,
    cpu: c.cpuCount ? c.cpu / c.cpuCount : null,
    mem: c.mem,
    memLimit: c.memLimit,
    running: c.running,
    restarts: c.restarts,
  }));
  return { ts: bucket.minute, host, containers };
}

export class MinuteAggregator {
  private current: Bucket | undefined;
  private readonly pending: MinuteRows[] = [];

  /**
   * Adds one 15 s sample. A sample from a later minute closes the current one.
   * `system` null: no usable host reading (the first one, without a baseline); `apps` null: Docker was unavailable.
   */
  add(ts: number, system: SystemMetrics | null, apps: readonly AppMetrics[] | null) {
    const minute = minuteOf(ts);
    if (this.current && this.current.minute !== minute) this.close();
    const bucket: Bucket = (this.current ??= { minute, containers: new Map<string, ContainerAcc>() });

    const h = bucket.host;
    if (!system) {
      // Nothing to add for the host.
    } else if (h) {
      h.count += 1;
      h.cpu += system.cpuPercent;
      h.netRx += system.networkRxBytesPerSecond;
      h.netTx += system.networkTxBytesPerSecond;
      h.load1 += system.loadAverage;
      h.last = system;
    } else {
      bucket.host = { count: 1, cpu: system.cpuPercent, netRx: system.networkRxBytesPerSecond, netTx: system.networkTxBytesPerSecond, load1: system.loadAverage, last: system };
    }

    for (const app of apps ?? []) {
      if (app.status === "unknown") continue;
      const running = app.status !== "offline";
      let c = bucket.containers.get(app.container);
      if (!c) bucket.containers.set(app.container, (c = { cpuCount: 0, cpu: 0, running, mem: null, memLimit: null, restarts: null }));
      if (running && app.memoryLimitBytes > 0) {
        c.cpuCount += 1;
        c.cpu += app.cpuPercent;
        c.mem = app.memoryBytes;
        c.memLimit = app.memoryLimitBytes;
      } else if (!running) {
        c.mem = null;
        c.memLimit = null;
      }
      c.running = running;
      c.restarts = app.restartCount;
    }
  }

  /** The finished minutes (oldest first), closing the current one too once `now` is past it. Clears them. */
  drain(now: number): MinuteRows[] {
    if (this.current && this.current.minute < minuteOf(now)) this.close();
    return this.pending.splice(0);
  }

  /** Puts rows back after a failed write (bounded, newest kept). */
  requeue(rows: MinuteRows[]) {
    this.pending.unshift(...rows);
    this.trim();
  }

  get pendingCount() {
    return this.pending.length;
  }

  private close() {
    if (!this.current) return;
    this.pending.push(finish(this.current));
    this.current = undefined;
    this.trim();
  }

  private trim() {
    if (this.pending.length > MAX_PENDING_MINUTES) this.pending.splice(0, this.pending.length - MAX_PENDING_MINUTES);
  }
}
