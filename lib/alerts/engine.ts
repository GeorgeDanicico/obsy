// The alert engine: evaluates every (rule, target) instance on each collector cycle and drives
//
//   OK ──true──▶ PENDING ──true for "for"──▶ FIRING ──false 2× in a row──▶ RESOLVED (→ OK)
//                  └──false──▶ OK (silently)        └─ reminder every 6 h (critical only)
//
// Pure apart from its injected dependencies (clock, store, queue). Evaluation is synchronous and does no
// DB reads: states are loaded once (when the store opens) and only transitions are written.

import { createHash, randomBytes } from "node:crypto";

import type { ServicesConfig } from "../config/types";
import { tryParseDuration } from "../config/types";
import type { CycleEvent } from "../collector/snapshot";
import type { AckSource, AlertEvent, Store } from "../store/types";
import { resolveAlertsConfig, type AlertsConfig, type ResolvedAlertsConfig } from "./config";
import { splitAiMessage } from "./integrations";
import { metricDefinition, observeCycle, readMetric, RestartHistory, servicesDownByContainer, type MetricId, type MetricInput, type Reading } from "./metrics";
import type { NotificationQueue, DeliveryResult } from "./queue";
import { expandRules, HOST_TARGET, instanceKey, isMuted, type ExpandedRule, type RuleInstance } from "./rules";
import { SEVERITIES, type AlertNotification, type Comparison, type InstanceState, type NotificationKind, type Severity } from "./types";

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
/** `alert_events.source` of test alerts (AI-style test alerts use "ai", like real AI events). */
export const TEST_EVENT_SOURCE = "test";
/** Prefix of test alert ids: `test-<12 hex>` (17 characters, well inside Telegram's 64-byte callback_data). */
export const TEST_EVENT_PREFIX = "test-";
const AI_RULE_ID = "ai";
const AI_SOURCE = "ai";

export type AlertStore = Pick<
  Store,
  "upsertAlertState" | "getAlertStates" | "deleteAlertState" | "insertAlertEvent" | "resolveAlertEvent" | "getAlertEvent" | "ackAlertEvent"
>;

export type AckResult = { ok: true; event: AlertEvent; changed: boolean } | { ok: false; error: "not-found" | "store-unavailable" };

export type TestAlertRequest = {
  /** Default "firing". "resolved" needs `eventId`. */
  kind?: "firing" | "resolved";
  /** Build the test from this rule's real instance (name, target label, metric, unit, threshold). */
  ruleId?: string;
  /** With `ruleId`: the instance's target (default: the rule's first instance). With `source: "ai"`: "host" or a service id. */
  target?: string;
  /** Overrides the rule's (or the default) severity. */
  severity?: Severity;
  /** An AI-style test event (rule "ai", 🤖 in Telegram). */
  source?: "ai";
  /** For kind "resolved": the id of an unresolved test event. */
  eventId?: string;
};

export type TestAlertError =
  | "invalid-request"
  | "rules-not-loaded"
  | "unknown-rule"
  | "unknown-target"
  | "store-unavailable"
  | "event-not-found"
  | "not-a-test-event"
  | "already-resolved";

export type TestAlertResult =
  | {
      ok: true;
      kind: "firing" | "resolved";
      eventId: string;
      /** False when obsy.db was not available: the notification went out but there is no history row. */
      stored: boolean;
      results: DeliveryResult[];
    }
  | { ok: false; error: TestAlertError; message: string };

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
  /** When the firing incident was acknowledged (stops reminders); stored in `alert_state.acked_at`. */
  ackedAt: number | null;
  /** Who acknowledged it (memory only: from the ack call, or the event row when loaded). */
  ackedBy: string | null;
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
  ackedAt: number | null;
  ackedBy: string | null;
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
  const ackListeners = new Set<(event: AlertEvent) => void>();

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
    write((db) => db.upsertAlertState({ ruleId: t.ruleId, target: t.target, state: t.state, since: t.since, value: t.value, lastNotifiedAt: t.lastNotifiedAt, ackedAt: t.ackedAt }));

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
      const eventId = row.state === "firing" ? eventIdFor(row.ruleId, row.target, row.since) : null;
      const ackedAt = row.state === "firing" ? row.ackedAt : null;
      let ackedBy: string | null = null;
      if (ackedAt !== null && eventId !== null) {
        try {
          ackedBy = opened.getAlertEvent(eventId)?.ackedBy ?? null;
        } catch {
          // Only the name is missing; the ack itself still stops reminders.
        }
      }
      tracked.set(key, {
        ruleId: row.ruleId,
        target: row.target,
        state: row.state,
        since: row.since,
        value: row.value,
        lastNotifiedAt: row.lastNotifiedAt,
        falseCount: 0,
        eventId,
        seenAt: null,
        ackedAt,
        ackedBy,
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
      t = { ruleId: instance.ruleId, target: instance.target, state: "pending", since: at, value: reading.value, lastNotifiedAt: null, falseCount: 0, eventId: null, seenAt: at, ackedAt: null, ackedBy: null };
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
      // Fired while muted and still firing now that the mute is over: announce it (once), unless already acknowledged.
      if (t.lastNotifiedAt === null && t.ackedAt === null && !muted()) {
        queue.push(notification("firing", instance, t, at));
        t.lastNotifiedAt = at;
        persist(t);
        return;
      }
      const repeatMs = config.channels.telegram.repeat === null ? undefined : tryParseDuration(config.channels.telegram.repeat);
      // An acknowledged alert gets no reminders (it still resolves, with its resolved message).
      if (instance.severity === "critical" && t.ackedAt === null && repeatMs !== undefined && at - (t.lastNotifiedAt ?? t.since) >= repeatMs && !muted()) {
        queue.push(notification("reminder", instance, t, at));
        t.lastNotifiedAt = at;
        persist(t);
      }
      return;
    }
    t.falseCount += 1;
    if (t.falseCount >= RESOLVE_AFTER_FALSE) resolve(instance.key, t, at, { instance, muted: muted(), notifyResolved: config.channels.telegram.notifyResolved });
  }

  // ---- test alerts ----

  const testError = (error: TestAlertError, message: string): TestAlertResult => ({ ok: false, error, message });

  /** A value just past the threshold in the rule's direction (0/1 metrics: the failing value). */
  function pastThreshold(instance: RuleInstance): number {
    const metric = metricDefinition(instance.metric);
    const { threshold, comparison } = instance;
    if (metric.boolean) return comparison === "above" ? (metric.max ?? 1) : 0;
    const integral = Number.isInteger(threshold);
    const raw = Math.max(1, Math.abs(threshold) * 0.05);
    const delta = integral ? Math.round(raw) : Math.round(raw * 10) / 10;
    if (comparison === "above") {
      const value = threshold + delta;
      return metric.max !== undefined && value > metric.max && threshold < metric.max ? metric.max : value;
    }
    const value = threshold - delta;
    return value < 0 && threshold > 0 ? 0 : value;
  }

  function storeTestEvent(event: Parameters<AlertStore["insertAlertEvent"]>[0]): boolean {
    ensureStore();
    if (!store) return false;
    try {
      store.insertAlertEvent(event);
      return true;
    } catch (error) {
      log(`test alert could not be saved: ${messageOf(error)}`);
      return false;
    }
  }

  async function fireTest(request: TestAlertRequest): Promise<TestAlertResult> {
    const at = now();
    const eventId = `${TEST_EVENT_PREFIX}${randomBytes(6).toString("hex")}`;
    let n: AlertNotification;
    let rowMessage: string;
    let rowSource = TEST_EVENT_SOURCE;

    if (request.source === AI_SOURCE) {
      if (request.ruleId !== undefined) return testError("invalid-request", 'ruleId cannot be combined with source "ai"');
      let serviceId: string | undefined;
      let serviceName: string | undefined;
      if (request.target !== undefined && request.target !== HOST_TARGET) {
        if (!expansion) return testError("rules-not-loaded", "The alert rules are not loaded yet (the first collector cycle has not run)");
        const service = expansion.services.services.find((s) => s.id === request.target);
        if (!service) return testError("unknown-target", `Unknown target "${request.target}": use "host" or a service id`);
        serviceId = service.id;
        serviceName = service.name;
      }
      const title = "Test AI event";
      const body = "This is a test AI event from Obsy";
      rowMessage = `${title}\n${body}`;
      rowSource = AI_SOURCE;
      n = {
        kind: "firing",
        test: true,
        severity: request.severity ?? "warning",
        ruleId: AI_RULE_ID,
        ruleName: title,
        target: serviceId ?? HOST_TARGET,
        targetLabel: serviceName ?? "Host",
        ...(serviceId !== undefined ? { serviceId, serviceName } : {}),
        metric: "ai",
        value: null,
        threshold: 0,
        comparison: "above",
        unit: "",
        message: body,
        startedAt: at,
        at,
        durationMs: 0,
        eventId,
        source: "ai",
        link: serviceId ? `/services/${serviceId}` : "/host",
      };
    } else if (request.ruleId !== undefined) {
      if (!expansion) return testError("rules-not-loaded", "The alert rules are not loaded yet (the first collector cycle has not run)");
      const rule = expansion.rules.find((r) => r.id === request.ruleId);
      if (!rule) return testError("unknown-rule", `Unknown rule "${request.ruleId}"`);
      const instance = request.target === undefined ? rule.instances[0] : rule.instances.find((i) => i.target === request.target);
      if (!instance) {
        return testError("unknown-target", request.target === undefined ? `Rule "${rule.id}" has no targets` : `Rule "${rule.id}" has no target "${request.target}"`);
      }
      const value = pastThreshold(instance);
      const fake: Tracked = { ruleId: instance.ruleId, target: instance.target, state: "firing", since: at, value, lastNotifiedAt: null, falseCount: 0, eventId, seenAt: null, ackedAt: null, ackedBy: null };
      n = { ...notification("firing", instance, fake, at), test: true, severity: request.severity ?? instance.severity };
      rowMessage = n.message;
    } else {
      if (request.target !== undefined) return testError("invalid-request", "target needs a ruleId (or source \"ai\")");
      const hostname = expansion?.hostname ?? "obsy";
      const message = "This is a test notification from Obsy";
      rowMessage = message;
      n = {
        kind: "firing",
        test: true,
        severity: request.severity ?? "critical",
        ruleId: "test",
        ruleName: "Test notification",
        target: HOST_TARGET,
        targetLabel: `Host (${hostname})`,
        metric: "host.memory.percent",
        value: 93.4,
        threshold: 90,
        comparison: "above",
        unit: "%",
        message,
        startedAt: at,
        at,
        durationMs: 0,
        eventId,
        link: "/alerts",
      };
    }

    const stored = storeTestEvent({
      id: eventId,
      ruleId: n.ruleId,
      target: n.target,
      severity: n.severity,
      state: "firing",
      value: n.value,
      threshold: n.source === AI_SOURCE ? null : n.threshold,
      message: rowMessage,
      source: rowSource,
      startedAt: at,
      resolvedAt: null,
      test: true,
    });
    const results = await queue.deliverNow([n]);
    return { ok: true, kind: "firing", eventId, stored, results };
  }

  async function resolveTest(request: TestAlertRequest): Promise<TestAlertResult> {
    if (!request.eventId) return testError("invalid-request", "Resolving a test alert needs its eventId");
    ensureStore();
    if (!store) return testError("store-unavailable", "obsy.db is not available");
    let event: AlertEvent | null;
    try {
      event = store.getAlertEvent(request.eventId);
    } catch (error) {
      return testError("store-unavailable", `obsy.db is not available: ${messageOf(error)}`);
    }
    if (!event) return testError("event-not-found", `No alert event "${request.eventId}"`);
    if (!event.test) return testError("not-a-test-event", `"${request.eventId}" is a real alert, not a test alert`);
    if (event.state === "resolved" || event.resolvedAt !== null) return testError("already-resolved", `Test alert "${request.eventId}" is already resolved`);
    const at = now();
    try {
      store.resolveAlertEvent(event.id, at);
    } catch (error) {
      return testError("store-unavailable", `obsy.db is not available: ${messageOf(error)}`);
    }
    const results = await queue.deliverNow([resolvedTestNotification(event, at)]);
    return { ok: true, kind: "resolved", eventId: event.id, stored: true, results };
  }

  /** The resolved message of a stored test event, labelled from the current rules when it was rule-based. */
  function resolvedTestNotification(event: AlertEvent, at: number): AlertNotification {
    const severity = (SEVERITIES as readonly string[]).includes(event.severity) ? (event.severity as Severity) : "warning";
    const base = { kind: "resolved" as const, test: true, severity, ruleId: event.ruleId, target: event.target, startedAt: event.startedAt, at, durationMs: Math.max(0, at - event.startedAt), eventId: event.id };
    const serviceIdOf = (target: string) => (target === HOST_TARGET ? undefined : target.split(":")[0]);
    if (event.source === AI_SOURCE) {
      const { title } = splitAiMessage(event.message);
      const serviceId = serviceIdOf(event.target);
      const serviceName = serviceId ? expansion?.services.services.find((s) => s.id === serviceId)?.name : undefined;
      return {
        ...base,
        ruleName: title,
        targetLabel: serviceName ?? (serviceId ? serviceId : "Host"),
        ...(serviceId !== undefined ? { serviceId, serviceName: serviceName ?? serviceId } : {}),
        metric: "ai",
        value: null,
        threshold: 0,
        comparison: "above",
        unit: "",
        message: `Resolved: ${title}`,
        source: "ai",
        link: serviceId ? `/services/${serviceId}` : "/host",
      };
    }
    const instance = expansion?.byKey.get(instanceKey(event.ruleId, event.target));
    if (instance) {
      const fake: Tracked = { ruleId: event.ruleId, target: event.target, state: "firing", since: event.startedAt, value: event.value, lastNotifiedAt: null, falseCount: 0, eventId: event.id, seenAt: null, ackedAt: null, ackedBy: null };
      return { ...notification("resolved", instance, fake, at), test: true, severity };
    }
    const synthetic = event.ruleId === "test";
    return {
      ...base,
      ruleName: synthetic ? "Test notification" : event.ruleId,
      targetLabel: event.target === HOST_TARGET ? `Host (${expansion?.hostname ?? "obsy"})` : event.target,
      metric: synthetic ? "host.memory.percent" : "",
      value: event.value,
      threshold: event.threshold ?? 0,
      comparison: "above",
      unit: synthetic ? "%" : "",
      message: synthetic ? "Resolved: test notification from Obsy" : `Resolved: ${event.ruleId} · ${event.target}`,
      link: synthetic ? "/alerts" : event.target === HOST_TARGET ? "/host" : `/services/${serviceIdOf(event.target)}`,
    };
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
          ackedAt: t.ackedAt,
          ackedBy: t.ackedBy,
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

    /**
     * Acknowledges an alert event (from Telegram or the web UI). The first ack wins: acking again returns
     * `changed: false` and keeps the original who/when. Resolved events (and test events) may be acked too, for
     * the record; only an unknown id or an unavailable store are errors. When the event is the current incident
     * of a firing alert, that alert gets no more reminders; it still resolves and sends its resolved message.
     * `onAck` listeners are called after a changed ack.
     */
    ack(eventId: string, ack: { by: string; source: AckSource }): AckResult {
      ensureStore();
      if (!store) return { ok: false, error: "store-unavailable" };
      let result: ReturnType<AlertStore["ackAlertEvent"]>;
      try {
        result = store.ackAlertEvent(eventId, { at: now(), by: ack.by, source: ack.source });
      } catch (error) {
        log(`alert ack failed: ${messageOf(error)}`);
        return { ok: false, error: "store-unavailable" };
      }
      if (!result) return { ok: false, error: "not-found" };
      const { event, changed } = result;
      if (event.ackedAt !== null) {
        for (const t of tracked.values()) {
          if (t.state !== "firing" || t.eventId !== eventId || t.ackedAt !== null) continue;
          t.ackedAt = event.ackedAt;
          t.ackedBy = event.ackedBy;
          persist(t);
        }
      }
      if (changed) {
        for (const listener of [...ackListeners]) {
          try {
            listener(event);
          } catch (error) {
            log(`alert ack listener failed: ${messageOf(error)}`);
          }
        }
      }
      return { ok: true, event, changed };
    },

    /** Calls `listener` after every changed ack, whatever its source (see `event.ackSource`). Returns an unsubscribe function. */
    onAck(listener: (event: AlertEvent) => void): () => void {
      ackListeners.add(listener);
      return () => {
        ackListeners.delete(listener);
      };
    },

    /**
     * Sends a test alert to every notifier right away (one attempt each) and records it in the history as a test
     * event (`test: true`, id `test-…`). Test events never touch the engine's tracked state or `alert_state`.
     *
     * - firing (default): from a real rule instance when `ruleId` is given (`target` defaults to its first instance),
     *   else a synthetic host-memory alert; `source: "ai"` sends an AI-style event instead. `severity` overrides.
     *   When obsy.db is unavailable it is still delivered (`stored: false`).
     * - resolved: resolves the unresolved test event `eventId` and sends its resolved message.
     *
     * Never throws for bad input: returns `{ ok: false, error, message }`. `fresh` (as in `ruleInstances`) makes
     * rule edits count before the next collector cycle.
     */
    async test(request: TestAlertRequest = {}, fresh?: { services: ServicesConfig; alerts: AlertsConfig }): Promise<TestAlertResult> {
      const kind = request.kind ?? "firing";
      if (kind !== "firing" && kind !== "resolved") return testError("invalid-request", 'kind must be "firing" or "resolved"');
      if (request.severity !== undefined && !SEVERITIES.includes(request.severity)) return testError("invalid-request", 'severity must be "info", "warning" or "critical"');
      if (request.source !== undefined && request.source !== AI_SOURCE) return testError("invalid-request", 'source must be "ai" when given');
      if (expansion && fresh) expand(fresh.services, fresh.alerts, expansion.hostname);
      return kind === "resolved" ? resolveTest(request) : fireTest(request);
    },
  };
  return engine;
}

export type AlertEngine = ReturnType<typeof createAlertEngine>;
