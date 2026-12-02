// Test helpers for the alert engine: cycle events, a recording notifier, an engine on a fake clock. Not imported by the app.

import { mapServicesToApps } from "../collector/apps";
import { system, testConfig } from "../collector/testing";
import type { AppMetrics, CheckResultFeedEntry, CycleEvent, ServiceLogMetrics, SystemMetrics } from "../collector/snapshot";
import type { ServicesConfig } from "../config/types";
import { openStore } from "../store/store";
import type { Store } from "../store/types";
import type { AlertsConfig } from "./config";
import { createAlertEngine, type AlertStore } from "./engine";
import { createNotificationQueue } from "./queue";
import type { AlertNotification, Notifier } from "./types";

export { testConfig };
export const T0 = Date.parse("2026-11-28T12:00:00.000Z");

export type CycleOptions = {
  config?: ServicesConfig;
  system?: Partial<SystemMetrics>;
  dockerAvailable?: boolean;
  /** Per container name. */
  apps?: Record<string, Partial<AppMetrics>>;
  serviceMetrics?: Record<string, Partial<ServiceLogMetrics>>;
  checks?: CheckResultFeedEntry[];
  at: number;
};

export function cycle(options: CycleOptions): CycleEvent {
  const config = options.config ?? testConfig;
  const dockerAvailable = options.dockerAvailable ?? true;
  const apps: AppMetrics[] = mapServicesToApps(config).map((app) => ({
    id: app.id,
    name: app.name,
    container: app.container,
    serviceId: app.serviceId,
    role: app.role,
    status: dockerAvailable ? "live" : "unknown",
    health: "none",
    cpuPercent: 1,
    memoryBytes: 100,
    memoryLimitBytes: 1000,
    memoryPercent: 10,
    networkRxBytes: 0,
    networkTxBytes: 0,
    blockReadBytes: 0,
    blockWriteBytes: 0,
    uptimeSeconds: 100,
    restartCount: 0,
    image: "x",
    lastChecked: new Date(options.at).toISOString(),
    ...options.apps?.[app.container],
  }));
  const serviceMetrics = new Map<string, ServiceLogMetrics>();
  for (const [serviceId, metrics] of Object.entries(options.serviceMetrics ?? {})) {
    serviceMetrics.set(serviceId, { serviceId, at: options.at, reqPerMin: null, errorRate: null, p95Ms: null, heartbeatAgeS: null, heartbeatStale: null, partial: false, ...metrics });
  }
  return {
    snapshot: {
      generatedAt: new Date(options.at).toISOString(),
      hostname: "vps",
      dockerAvailable,
      restartEnabled: false,
      system: system({ memoryTotalBytes: 4000, ...options.system }),
      apps,
      processes: [],
    },
    serviceMetrics,
    config,
    ...(options.checks ? { checks: new Map(options.checks.map((entry) => [`${entry.serviceId}:${entry.checkId}`, entry])) } : {}),
  };
}

export class RecordingNotifier implements Notifier {
  readonly name: string;
  batches: AlertNotification[][] = [];
  failuresLeft = 0;
  attempts = 0;
  constructor(name = "recording") {
    this.name = name;
  }
  async deliver(batch: readonly AlertNotification[]) {
    this.attempts += 1;
    if (this.failuresLeft > 0) {
      this.failuresLeft -= 1;
      throw new Error("send failed");
    }
    this.batches.push([...batch]);
  }
  get all() {
    return this.batches.flat();
  }
  kinds() {
    return this.all.map((n) => `${n.kind}:${n.ruleId}@${n.target}`);
  }
}

export const defaults = (patch: Partial<AlertsConfig> = {}): AlertsConfig => ({
  version: 2,
  defaults: true,
  channels: { telegram: { enabled: true, notifyResolved: true } },
  overrides: [],
  rules: [],
  mutes: [],
  ...patch,
});

/** An engine on a fake clock with a `:memory:` store (shareable to simulate a restart) and a recording notifier. */
export function harness(options: { store?: Store; config?: AlertsConfig; openStore?: () => AlertStore } = {}) {
  let clock = T0;
  const store = options.store ?? openStore(":memory:");
  const notifier = new RecordingNotifier();
  const logs: string[] = [];
  const queue = createNotificationQueue({ notifiers: [notifier], log: (m) => logs.push(m), now: () => clock });
  const engine = createAlertEngine({ queue, now: () => clock, openStore: options.openStore ?? (() => store), log: (m) => logs.push(m) });
  let config = options.config ?? defaults();
  const h = {
    store,
    notifier,
    engine,
    queue,
    logs,
    get now() {
      return clock;
    },
    setConfig(next: AlertsConfig) {
      config = next;
    },
    /** Advances the clock by `ms`, then evaluates a cycle built from `options`. */
    run(ms: number, cycleOptions: Omit<CycleOptions, "at"> = {}) {
      clock += ms;
      engine.evaluate(cycle({ ...cycleOptions, at: clock }), config);
    },
    /** Runs `count` cycles 15 s apart. */
    runFor(count: number, cycleOptions: Omit<CycleOptions, "at"> = {}) {
      for (let i = 0; i < count; i += 1) h.run(15_000, cycleOptions);
    },
    async flush() {
      await queue.flush();
      return notifier.kinds();
    },
    state(ruleId: string, target: string) {
      return engine.ruleInstances().find((rule) => rule.id === ruleId)?.instances.find((instance) => instance.target === target);
    },
  };
  return h;
}
