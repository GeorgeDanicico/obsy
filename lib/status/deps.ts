// The real sources for the status routes: the process-wide collector, services.json and obsy.db.

import { startCollector } from "../collector/collector";
import { getServicesConfig } from "../config/services";
import { getStore } from "../store/store";
import type { StatusDeps } from "./build";

export function defaultStatusDeps(): StatusDeps {
  const collector = startCollector();
  return {
    now: Date.now,
    // The cached snapshot; only when there is none yet, join (or start) one collection.
    getSnapshot: async () => collector.latest() ?? (await collector.refresh()),
    serviceMetrics: () => collector.serviceMetrics(),
    collectorStatus: () => collector.status(),
    getConfig: getServicesConfig,
    // The collector opens obsy.db; getStore() returns that same process-wide handle.
    getStore: () => (collector.status().store.open ? getStore() : null),
  };
}
