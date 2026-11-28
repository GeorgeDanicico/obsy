// The alert engine: evaluates every (rule, target) instance on each collector cycle and drives
//
//   OK ──true──▶ PENDING ──true for "for"──▶ FIRING ──false 2× in a row──▶ RESOLVED (→ OK)
//                  └──false──▶ OK (silently)        └─ reminder every 6 h (critical only)
//
// Pure apart from its injected dependencies (clock, store, queue). Evaluation is synchronous and does no
// DB reads: states are loaded once (when the store opens) and only transitions are written.

import { createHash } from "node:crypto";

import type { ServicesConfig } from "../config/types";
import { tryParseDuration } from "../config/types";
import type { CycleEvent } from "../collector/snapshot";
import type { Store } from "../store/types";
import { resolveAlertsConfig, type AlertsConfig, type ResolvedAlertsConfig } from "./config";
import { metricDefinition, observeCycle, readMetric, RestartHistory, servicesDownByContainer, type MetricId, type MetricInput, type Reading } from "./metrics";
import type { NotificationQueue, DeliveryResult } from "./queue";
import { expandRules, HOST_TARGET, instanceKey, isMuted, type ExpandedRule, type RuleInstance } from "./rules";
import type { AlertNotification, Comparison, InstanceState, NotificationKind, Severity } from "./types";

/** Consecutive false evaluations that resolve a firing alert. */
export const RESOLVE_AFTER_FALSE = 2;
/** "for" is met slightly early so a 15 s "for" fires on the second 15 s cycle despite timer jitter. */
export const FOR_SLACK_MS = 2_000;
export const STORE_RETRY_MS = 5 * 60_000;
/**
 * A PENDING alert whose condition was last seen longer ago than this (Obsy was down, the collector stalled,
 * data was missing, the clock jumped) starts its "for" again: one sample after a gap is no proof it held all along.
 */
export const MAX_PENDING_GAP_MS = 2 * 60_000;
export const EVENT_SOURCE = "engine";

export type AlertStore = Pick<Store, "upsertAlertState" | "getAlertStates" | "deleteAlertState" | "insertAlertEvent" | "resolveAlertEvent">;

export type AlertEngineDeps = {
  queue: NotificationQueue;
  now?: () => number;
  /** Opens the store; may throw (retried every 5 minutes, the engine keeps working in memory meanwhile). */
  openStore?: () => AlertStore;
  log?: (message: string) => void;
  storeRetryMs?: number;
};

type Tracked = {
  ruleId: string;
  target: string;
  state: "pending" | "firing";
  /** When the condition first held (pending start); the alert's startedAt. */
  since: number;
  value: number | null;
  lastNotifiedAt: number | null;
  falseCount: number;
  eventId: string | null;
  /** When the condition was last evaluated (in memory only; null for a state loaded from the store). */
  seenAt: number | null;
};

export type ActiveAlert = {
  ruleId: string;
  ruleName: string;
  target: string;
  targetLabel: string;
  serviceId?: string;
  serviceName?: string;
  severity: Severity;
  state: "pending" | "firing";
  startedAt: number;
  durationMs: number;
  value: number | null;
  threshold: number | null;
  comparison: Comparison | null;
  unit: string;
  eventId: string | null;
  muted: boolean;
  link: string;
};

export type InstanceView = {
  target: string;
  targetLabel: string;
  serviceId?: string;
  serviceName?: string;
  metric: MetricId;
  comparison: Comparison;
  enabled: boolean;
  muted: boolean;
  threshold: number;
  for: string | null;
  forMs: number;
  severity: Severity;
  state: InstanceState;
  since: number | null;
  /** The latest value; null when unknown. */
  value: number | null;
  unit: string;
  eventId: string | null;
  link: string;
};

export type RuleView = Omit<ExpandedRule, "instances"> & { unit: string; instances: InstanceView[] };

export type EngineStatus = {
  evaluations: number;
  lastEvaluationAt: string | null;
  lastEvaluationMs: number | null;
  lastError: { message: string; at: string } | null;
  instances: number;
  enabledInstances: number;
  pending: number;
  firing: number;
  dockerAvailable: boolean | null;
  store: { open: boolean; error: string | null };
  queue: ReturnType<NotificationQueue["status"]>;
  notifiers: string[];
};

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 500);

export function eventIdFor(ruleId: string, target: string, since: number): string {
  return createHash("sha1").update(`${ruleId}\n${target}\n${since}`).digest("hex").slice(0, 20);
}

function holds(reading: Reading, comparison: Comparison, threshold: number, margin: number): boolean {
  if (!reading.eligible) return false;
  return comparison === "above" ? reading.value > threshold - margin : reading.value < threshold + margin;
}

function formatValue(value: number | null, unit: string): string {
  if (value === null) return "unknown";
  const rounded = Number.isInteger(value) ? String(value) : value.toFixed(Math.abs(value) >= 100 ? 0 : 1);
  return unit ? `${rounded}${unit === "%" ? " %" : ` ${unit}`}` : rounded;
}

export function createAlertEngine(deps: AlertEngineDeps) {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((message: string) => console.error(`[obsy] ${message}`));
  const storeRetryMs = deps.storeRetryMs ?? STORE_RETRY_MS;
  const queue = deps.queue;

  const tracked = new Map<string, Tracked>();
  const lastValues = new Map<string, number | null>();
  const restarts = new RestartHistory();

  let store: AlertStore | null = null;
  let storeError: string | null = null;
  let storeAttemptAt: number | null = null;
  let writeErrorLoggedAt: number | null = null;

  let expansion: { services: ServicesConfig; alerts: AlertsConfig; hostname: string; resolved: ResolvedAlertsConfig; rules: ExpandedRule[]; byKey: Map<string, RuleInstance> } | null = null;
  let evaluations = 0;
  let lastEvaluationAt: number | null = null;
  let lastEvaluationMs: number | null = null;
  let lastError: EngineStatus["lastError"] = null;
  let dockerAvailable: boolean | null = null;
  /** The latest cycle's input: messages say whether a down container is stopped or unhealthy. */
  let currentInput: MetricInput | null = null;

  // ---- persistence ----

  function write(action: (db: AlertStore) => void) {
    if (!store) return;
    try {
      action(store);
    } catch (error) {
      const at = now();
      if (writeErrorLoggedAt === null || at - writeErrorLoggedAt >= 60_000) {
        writeErrorLoggedAt = at;
        log(`alert state could not be saved: ${messageOf(error)}`);
      }
    }
  }

  const persist = (t: Tracked) =>
    write((db) => db.upsertAlertState({ ruleId: t.ruleId, target: t.target, state: t.state, since: t.since, value: t.value, lastNotifiedAt: t.lastNotifiedAt }));

  /** Opens the store once (retrying every 5 minutes) and loads the saved states it has. */
  function ensureStore() {
    if (store || !deps.openStore) return;
    if (storeAttemptAt !== null && now() - storeAttemptAt < storeRetryMs) return;
    storeAttemptAt = now();
    let opened: AlertStore;
    let rows: ReturnType<AlertStore["getAlertStates"]>;
    try {
      opened = deps.openStore();
      rows = opened.getAlertStates();
    } catch (error) {
      storeError = messageOf(error);
      log(`alert engine: obsy.db is not available (alert state is kept in memory; retrying in ${Math.round(storeRetryMs / 60_000)} min): ${storeError}`);
      return;
    }
    store = opened;
    storeError = null;
    const fromMemory = new Set(tracked.keys());
    for (const row of rows) {
      const key = instanceKey(row.ruleId, row.target);
      if (tracked.has(key)) continue;
      if (row.state !== "pending" && row.state !== "firing") {
        write((db) => db.deleteAlertState(row.ruleId, row.target));
        continue;
      }
      tracked.set(key, {
        ruleId: row.ruleId,
        target: row.target,
        state: row.state,
        since: row.since,
        value: row.value,
        lastNotifiedAt: row.lastNotifiedAt,
        falseCount: 0,
        eventId: row.state === "firing" ? eventIdFor(row.ruleId, row.target, row.since) : null,
        seenAt: null,
      });
    }
    // States that changed while the store was closed.
    for (const key of fromMemory) persist(tracked.get(key)!);
  }

  // ---- config ----

  function expand(services: ServicesConfig, alerts: AlertsConfig, hostname: string) {
    if (expansion && expansion.services === services && expansion.alerts === alerts && expansion.hostname === hostname) return expansion;
    const resolved = resolveAlertsConfig(alerts);
    const rules = expandRules(services, resolved, hostname);
    const byKey = new Map(rules.flatMap((rule) => rule.instances.map((instance) => [instance.key, instance] as const)));
    expansion = { services, alerts, hostname, resolved, rules, byKey };
    return expansion;
  }

  // ---- notifications ----

  function describe(instance: RuleInstance, value: number | null): string {
    const metric = metricDefinition(instance.metric);
    const checkId = instance.ref.kind === "check" ? instance.ref.checkId : undefined;
    const app = instance.ref.kind === "container" ? currentInput?.appsByContainer.get(instance.ref.container) : undefined;
    const unhealthy = app !== undefined && app.status !== "offline" && app.status !== "unknown" && app.health === "unhealthy";
    if (instance.message) return instance.message({ targetLabel: instance.targetLabel, value, threshold: instance.threshold, unit: metric.unit, ...(checkId ? { checkId } : {}), ...(unhealthy ? { unhealthy } : {}) });
    return `${instance.targetLabel}: ${metric.label} is ${formatValue(value, metric.unit)} (${instance.comparison} ${formatValue(instance.threshold, metric.unit)})`;
  }

  function notification(kind: NotificationKind, instance: RuleInstance, t: Tracked, at: number): AlertNotification {
    const metric = metricDefinition(instance.metric);
    const firingMessage = describe(instance, t.value);
    return {
      kind,
      severity: instance.severity,
      ruleId: instance.ruleId,
      ruleName: instance.ruleName,
      target: instance.target,
      targetLabel: instance.targetLabel,
      ...(instance.serviceId !== undefined ? { serviceId: instance.serviceId, serviceName: instance.serviceName } : {}),
      metric: instance.metric,
      value: t.value,
      threshold: instance.threshold,
      comparison: instance.comparison,
      unit: metric.unit,
      message: kind === "resolved" ? `Resolved: ${instance.ruleName} · ${instance.targetLabel} (${metric.label} ${formatValue(t.value, metric.unit)})` : firingMessage,
      startedAt: t.since,
      at,
      durationMs: Math.max(0, at - t.since),
      eventId: t.eventId ?? eventIdFor(instance.ruleId, instance.target, t.since),
      link: instance.link,
    };
  }

  // ---- state machine ----

  function fire(instance: RuleInstance, t: Tracked, at: number, muted: boolean) {
    t.state = "firing";
    t.falseCount = 0;
    t.eventId = eventIdFor(t.ruleId, t.target, t.since);
    write((db) =>
      db.insertAlertEvent({
        id: t.eventId!,
        ruleId: t.ruleId,
        target: t.target,
        severity: instance.severity,
        state: "firing",
        value: t.value,
        threshold: instance.threshold,
        message: describe(instance, t.value),
        source: EVENT_SOURCE,
        startedAt: t.since,
        resolvedAt: null,
      }),
    );
    if (!muted) {
      queue.push(notification("firing", instance, t, at));
      t.lastNotifiedAt = at;
    }
    persist(t);
  }

  function resolve(key: string, t: Tracked, at: number, notify: { instance: RuleInstance; muted: boolean; notifyResolved: boolean } | null) {
    tracked.delete(key);
    if (t.state === "firing" && t.eventId) write((db) => db.resolveAlertEvent(t.eventId!, at));
    write((db) => db.deleteAlertState(t.ruleId, t.target));
    if (notify && t.state === "firing" && !notify.muted && notify.notifyResolved && t.lastNotifiedAt !== null) {
      queue.push(notification("resolved", notify.instance, t, at));
    }
  }

  function step(instance: RuleInstance, reading: Reading, at: number, config: ResolvedAlertsConfig, services: ServicesConfig) {
    const metric = metricDefinition(instance.metric);
    let t = tracked.get(instance.key);
    const margin = t?.state === "firing" ? (metric.resolveMargin ?? 0) : 0;
    const condition = holds(reading, instance.comparison, instance.threshold, margin);

    if (!t) {
      if (!condition) return;
      t = { ruleId: instance.ruleId, target: instance.target, state: "pending", since: at, value: reading.value, lastNotifiedAt: null, falseCount: 0, eventId: null, seenAt: at };
      tracked.set(instance.key, t);
      if (instance.forMs - FOR_SLACK_MS > 0) {
        persist(t);
        return;
      }
    }
    const muted = () => isMuted(instance, config.mutes, services, at, t!.since);
    const seenAt = t.seenAt;
    t.seenAt = at;

    if (t.state === "pending") {
      if (!condition) {
        tracked.delete(instance.key);
        write((db) => db.deleteAlertState(t!.ruleId, t!.target));
        return;
      }
      t.value = reading.value;
      // Loaded after a restart, after a gap in the data, or the clock went back: "for" starts again.
      if (seenAt === null || at < seenAt || at - seenAt > MAX_PENDING_GAP_MS || at < t.since) {
        t.since = at;
        persist(t);
      }
      if (at - t.since >= instance.forMs - FOR_SLACK_MS) fire(instance, t, at, muted());
      return;
    }

    t.value = reading.value;
    // The clock went back: keep the reminder schedule from stalling until it catches up.
    if (t.lastNotifiedAt !== null && t.lastNotifiedAt > at) t.lastNotifiedAt = at;
    if (condition) {
      t.falseCount = 0;
      // Fired while muted and still firing now that the mute is over: announce it (once).
      if (t.lastNotifiedAt === null && !muted()) {
        queue.push(notification("firing", instance, t, at));
        t.lastNotifiedAt = at;
        persist(t);
        return;
      }
      const repeatMs = config.channels.telegram.repeat === null ? undefined : tryParseDuration(config.channels.telegram.repeat);
      if (instance.severity === "critical" && repeatMs !== undefined && at - (t.lastNotifiedAt ?? t.since) >= repeatMs && !muted()) {
        queue.push(notification("reminder", instance, t, at));
        t.lastNotifiedAt = at;
        persist(t);
      }
      return;
    }
    t.falseCount += 1;
    if (t.falseCount >= RESOLVE_AFTER_FALSE) resolve(instance.key, t, at, { instance, muted: muted(), notifyResolved: config.channels.telegram.notifyResolved });
  }

  // ---- public ----

  const engine = {
    queue,

    /** Opens the store and loads saved states now (otherwise done by the first evaluation). */
    load() {
      ensureStore();
    },

    /** Evaluates one collector cycle. Synchronous; never throws (errors are recorded in `status()`). */
    evaluate(event: CycleEvent, alerts: AlertsConfig) {
      const startedAt = performance.now();
      const at = now();
      try {
        ensureStore();
        const { resolved, rules } = expand(event.config, alerts, event.snapshot.hostname);
        const input = observeCycle(event, at, restarts);
        currentInput = input;
        dockerAvailable = input.dockerAvailable;
        const live = new Set<string>();
        const coveredByContainer = servicesDownByContainer(event.config, input);
        for (const rule of rules) {
          for (const instance of rule.instances) {
            const reading = readMetric(instance.metric, instance.ref, input);
            lastValues.set(instance.key, reading?.value ?? null);
            if (!instance.enabled) continue;
            live.add(instance.key);
            // Missing data (and anything read through Docker while it is down) never changes state.
            if (!reading || (metricDefinition(instance.metric).needsDocker && !input.dockerAvailable)) continue;
            // One "Service down" per outage: while a container of the service is down (or Docker is), its checks hold their state.
            if (instance.ruleId === "service-down" && instance.source === "default" && instance.ref.kind === "check" && instance.serviceId !== undefined && coveredByContainer.has(instance.serviceId)) continue;
            step(instance, reading, at, resolved, event.config);
          }
        }
        // Targets removed from the config, rules turned off: resolve quietly.
        for (const [key, t] of [...tracked]) if (!live.has(key)) resolve(key, t, at, null);
        for (const key of [...lastValues.keys()]) if (!expansion!.byKey.has(key)) lastValues.delete(key);
        lastError = null;
      } catch (error) {
        lastError = { message: messageOf(error), at: new Date(at).toISOString() };
        log(`alert evaluation failed: ${lastError.message}`);
      }
      evaluations += 1;
      lastEvaluationAt = at;
      lastEvaluationMs = performance.now() - startedAt;
    },

    /** Firing and pending alerts, firing first, then newest first. */
    activeAlerts(): ActiveAlert[] {
      const at = now();
      const out: ActiveAlert[] = [];
      for (const [key, t] of tracked) {
        const instance = expansion?.byKey.get(key);
        const unit = instance ? metricDefinition(instance.metric).unit : "";
        out.push({
          ruleId: t.ruleId,
          ruleName: instance?.ruleName ?? t.ruleId,
          target: t.target,
          targetLabel: instance?.targetLabel ?? t.target,
          ...(instance?.serviceId !== undefined ? { serviceId: instance.serviceId, serviceName: instance.serviceName } : {}),
          severity: instance?.severity ?? "warning",
          state: t.state,
          startedAt: t.since,
          durationMs: Math.max(0, at - t.since),
          value: t.value,
          threshold: instance?.threshold ?? null,
          comparison: instance?.comparison ?? null,
          unit,
          eventId: t.eventId,
          muted: instance && expansion ? isMuted(instance, expansion.resolved.mutes, expansion.services, at, t.since) : false,
          link: instance?.link ?? (t.target === HOST_TARGET ? "/host" : `/services/${t.target.split(":")[0]}`),
        });
      }
      return out.sort((a, b) => (a.state === b.state ? b.startedAt - a.startedAt : a.state === "firing" ? -1 : 1));
    },

    /** Every rule with its targets, state, latest value and effective settings (for the Alerts page). */
    ruleInstances(fresh?: { services: ServicesConfig; alerts: AlertsConfig }): RuleView[] {
      // Edits made on the Alerts page show at once, not at the next collector cycle.
      if (expansion && fresh) expand(fresh.services, fresh.alerts, expansion.hostname);
      if (!expansion) return [];
      const at = now();
      const { resolved, services } = expansion;
      return expansion.rules.map(({ instances, ...rule }) => ({
        ...rule,
        unit: metricDefinition(rule.metric).unit,
        instances: instances.map((instance): InstanceView => {
          const t = tracked.get(instance.key);
          return {
            target: instance.target,
            targetLabel: instance.targetLabel,
            ...(instance.serviceId !== undefined ? { serviceId: instance.serviceId, serviceName: instance.serviceName } : {}),
            metric: instance.metric,
            comparison: instance.comparison,
            enabled: instance.enabled,
            muted: isMuted(instance, resolved.mutes, services, at, t?.since),
            threshold: instance.threshold,
            for: instance.for,
            forMs: instance.forMs,
            severity: instance.severity,
            state: t?.state ?? "ok",
            since: t?.since ?? null,
            value: lastValues.get(instance.key) ?? null,
            unit: metricDefinition(instance.metric).unit,
            eventId: t?.eventId ?? null,
            link: instance.link,
          };
        }),
      }));
    },

    status(): EngineStatus {
      let pending = 0;
      let firing = 0;
      for (const t of tracked.values()) t.state === "firing" ? (firing += 1) : (pending += 1);
      const all = expansion?.rules.flatMap((rule) => rule.instances) ?? [];
      return {
        evaluations,
        lastEvaluationAt: lastEvaluationAt === null ? null : new Date(lastEvaluationAt).toISOString(),
        lastEvaluationMs,
        lastError,
        instances: all.length,
        enabledInstances: all.filter((instance) => instance.enabled).length,
        pending,
        firing,
        dockerAvailable,
        store: { open: store !== null, error: storeError },
        queue: queue.status(),
        notifiers: queue.notifierNames(),
      };
    },

    /** Sends a test notification of the given kind to every notifier right away (one attempt each). */
    test(kind: NotificationKind = "firing"): Promise<DeliveryResult[]> {
      const at = now();
      const since = at - 4 * 60_000;
      const hostname = expansion?.hostname ?? "obsy";
      return queue.deliverNow([
        {
          kind,
          test: true,
          severity: "critical",
          ruleId: "test",
          ruleName: "Test notification",
          target: HOST_TARGET,
          targetLabel: `Host (${hostname})`,
          metric: "host.memory.percent",
          value: 93.4,
          threshold: 90,
          comparison: "above",
          unit: "%",
          message: kind === "resolved" ? "Resolved: test notification from Obsy" : "This is a test notification from Obsy",
          startedAt: since,
          at,
          durationMs: at - since,
          eventId: "test",
          link: "/alerts",
        },
      ]);
    },
  };
  return engine;
}

export type AlertEngine = ReturnType<typeof createAlertEngine>;
