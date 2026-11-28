// alerts.json: alert rules, overrides of the default rules, mutes and channel settings.
// See docs/plans/monitoring-v2.md, section 5. Hand-written validation with path-style messages.

import { configDir } from "../config/dir";
import { sharedConfigFile, type ConfigFile, type ConfigFileStatus } from "../config/file-store";
import { parseJson } from "../config/json";
import { tryParseDuration, type ValidationResult } from "../config/types";
import { ID_PATTERN } from "../config/validate";
import { DEFAULT_RULE_IDS, DEFAULT_RULES, FIXED_THRESHOLD_RULE_IDS } from "./defaults";
import { isMetricId, METRICS_BY_ID, type MetricId } from "./metrics";
import { SEVERITIES, type NotificationKind, type Severity } from "./types";

export const ALERTS_FILE = "alerts.json";
export const DEFAULT_REPEAT = "6h";
/** Shorter reminder intervals would re-send a critical alert every few cycles. */
export const MIN_REPEAT_MS = 5 * 60_000;

export type QuietHours = { from: string; to: string };

export type TelegramChannel = {
  enabled: boolean;
  /** Send a message when an alert resolves (default true). */
  notifyResolved?: boolean;
  /** For the Telegram notifier (T12): e.g. { from: "23:00", to: "07:00" }. */
  quietHours?: QuietHours | null;
  /** Re-notify critical alerts while they keep firing (default "6h"); null turns reminders off. */
  repeat?: string | null;
};

export type WebhookChannel = {
  enabled: boolean;
  /** http(s) URL that receives a signed JSON POST per notification batch. */
  url: string;
  /** Which notification kinds are sent (default firing + resolved). */
  events?: NotificationKind[];
  /** Request timeout (default 10000). */
  timeoutMs?: number;
};

/** The webhook URL's origin only: its path, query and user info may hold a secret. */
export function webhookOrigin(url: string | undefined): string | null {
  try {
    return url ? new URL(url).origin : null;
  } catch {
    return null;
  }
}

/** A copy of the config for API answers: the webhook URL is cut to its origin (alerts.json keeps the full URL). */
export function redactAlertsConfig<T extends AlertsConfig>(config: T): T {
  const webhook = config.channels?.webhook;
  if (!webhook || typeof webhook.url !== "string") return config;
  return { ...config, channels: { ...config.channels, webhook: { ...webhook, url: webhookOrigin(webhook.url) ?? "" } } };
}

export const WEBHOOK_EVENTS: readonly NotificationKind[] = ["firing", "resolved", "reminder"];

export type AlertOverride = {
  /** A default rule id (e.g. "host-memory") or a custom rule id. */
  rule: string;
  /** Only for this service; without it the override applies to every target of the rule. */
  service?: string;
  enabled?: boolean;
  threshold?: number;
  /** A duration such as "5m"; null fires on the first evaluation where the condition holds. */
  for?: string | null;
  severity?: Severity;
};

export type CustomRule = {
  id: string;
  name: string;
  /** Limit the rule to one service (service, container and check metrics). */
  service?: string;
  metric: MetricId;
  above?: number;
  below?: number;
  /** Default: fire on the first evaluation where the condition holds. */
  for?: string | null;
  severity: Severity;
};

export type AlertMute = {
  /** Mute only this rule (default: every rule). */
  rule?: string;
  /** Mute only this service (default: every target, including the host; "host" mutes the host rules). */
  service?: string;
  /** ISO time the mute ends; null = until the alert resolves (see `createdAt`). */
  until: string | null;
  /**
   * When the mute was made (ISO). With `until: null` the mute covers only alerts that started at or before
   * this time, so it ends with them ("until resolved"). Without it, an `until: null` mute lasts until removed.
   */
  createdAt?: string;
};

export type AlertsConfig = {
  version: 2;
  /** The built-in rules (section 5 of the plan); false turns all of them off. Default true. */
  defaults?: boolean;
  channels?: { telegram?: TelegramChannel; webhook?: WebhookChannel };
  overrides?: AlertOverride[];
  rules?: CustomRule[];
  mutes?: AlertMute[];
};

/** `AlertsConfig` with every optional part filled in. */
export type ResolvedAlertsConfig = {
  version: 2;
  defaults: boolean;
  channels: { telegram: Required<TelegramChannel> };
  overrides: readonly AlertOverride[];
  rules: readonly CustomRule[];
  mutes: readonly AlertMute[];
};

export const defaultAlertsConfig = (): AlertsConfig => ({
  version: 2,
  defaults: true,
  channels: { telegram: { enabled: true, notifyResolved: true } },
  overrides: [],
  rules: [],
  mutes: [],
});

export function resolveAlertsConfig(config: AlertsConfig): ResolvedAlertsConfig {
  const telegram = config.channels?.telegram;
  return {
    version: 2,
    defaults: config.defaults !== false,
    channels: {
      telegram: {
        enabled: telegram?.enabled ?? true,
        notifyResolved: telegram?.notifyResolved ?? true,
        quietHours: telegram?.quietHours ?? null,
        repeat: telegram?.repeat === undefined ? DEFAULT_REPEAT : telegram.repeat,
      },
    },
    overrides: config.overrides ?? [],
    rules: config.rules ?? [],
    mutes: config.mutes ?? [],
  };
}

// ---- validation ----

type Errors = string[];
type Obj = Record<string, unknown>;

const isObject = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);
const MAX_NAME_LENGTH = 100;
const MAX_ITEMS = 500;
const TIME_OF_DAY = /^([01]\d|2[0-3]):[0-5]\d$/;

function rejectUnknownKeys(value: Obj, allowed: readonly string[], path: string, errors: Errors) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) errors.push(`${path}.${key}: unknown key (allowed: ${allowed.join(", ")})`);
  }
}

function checkBoolean(value: unknown, path: string, errors: Errors) {
  if (typeof value !== "boolean") errors.push(`${path}: must be true or false`);
}

function checkId(value: unknown, path: string, errors: Errors) {
  if (typeof value !== "string") errors.push(`${path}: must be a string`);
  else if (!ID_PATTERN.test(value)) errors.push(`${path}: must be 1-63 lowercase letters, digits or dashes, starting with a letter or digit`);
}

function checkDuration(value: unknown, path: string, errors: Errors, allowNull: boolean) {
  if (value === null && allowNull) return;
  if (typeof value !== "string" || tryParseDuration(value) === undefined) {
    errors.push(`${path}: must be a duration such as "30s", "5m" or "1h"${allowNull ? ", or null" : ""}`);
  }
}

function checkSeverity(value: unknown, path: string, errors: Errors) {
  if (!SEVERITIES.includes(value as Severity)) errors.push(`${path}: must be "info", "warning" or "critical"`);
}

/** A threshold the metric can actually cross: never negative, at most 100 for shares in %, at most 1 for 0/1 flags. */
function checkThreshold(value: unknown, metric: MetricId | undefined, path: string, errors: Errors) {
  if (typeof value !== "number" || !Number.isFinite(value)) return void errors.push(`${path}: must be a number`);
  if (!metric) return;
  const max = METRICS_BY_ID.get(metric)?.max;
  if (value < 0) errors.push(`${path}: must be 0 or more`);
  else if (max !== undefined && value > max) errors.push(`${path}: must be at most ${max} for ${metric}`);
}

function checkIso(value: unknown, path: string, errors: Errors) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(value) || !Number.isFinite(Date.parse(value))) {
    errors.push(`${path}: must be an ISO time such as "2026-11-28T18:00:00Z"`);
  }
}

function checkArray(value: unknown, path: string, errors: Errors): value is unknown[] {
  if (!Array.isArray(value)) {
    errors.push(`${path}: must be an array`);
    return false;
  }
  if (value.length > MAX_ITEMS) {
    errors.push(`${path}: must have at most ${MAX_ITEMS} entries`);
    return false;
  }
  return true;
}

function checkWebhook(webhook: unknown, errors: Errors) {
  const path = "channels.webhook";
  if (!isObject(webhook)) return void errors.push(`${path}: must be an object`);
  rejectUnknownKeys(webhook, ["enabled", "url", "events", "timeoutMs"], path, errors);
  checkBoolean(webhook.enabled, `${path}.enabled`, errors);
  let urlOk = false;
  if (typeof webhook.url === "string") {
    try {
      const parsed = new URL(webhook.url);
      urlOk = parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
      urlOk = false;
    }
  }
  if (!urlOk) errors.push(`${path}.url: must be an http:// or https:// URL`);
  if (webhook.events !== undefined) {
    if (!Array.isArray(webhook.events) || webhook.events.length === 0 || webhook.events.some((e) => !WEBHOOK_EVENTS.includes(e as NotificationKind))) {
      errors.push(`${path}.events: must be a non-empty array of ${WEBHOOK_EVENTS.map((e) => `"${e}"`).join(", ")}`);
    }
  }
  if (webhook.timeoutMs !== undefined && (typeof webhook.timeoutMs !== "number" || !Number.isInteger(webhook.timeoutMs) || webhook.timeoutMs < 1000 || webhook.timeoutMs > 60000)) {
    errors.push(`${path}.timeoutMs: must be a whole number of milliseconds between 1000 and 60000`);
  }
}

function checkChannels(value: unknown, errors: Errors) {
  if (!isObject(value)) return void errors.push("channels: must be an object");
  rejectUnknownKeys(value, ["telegram", "webhook"], "channels", errors);
  if (value.webhook !== undefined) checkWebhook(value.webhook, errors);
  if (value.telegram === undefined) return;
  const telegram = value.telegram;
  const path = "channels.telegram";
  if (!isObject(telegram)) return void errors.push(`${path}: must be an object`);
  rejectUnknownKeys(telegram, ["enabled", "notifyResolved", "quietHours", "repeat"], path, errors);
  checkBoolean(telegram.enabled, `${path}.enabled`, errors);
  if (telegram.notifyResolved !== undefined) checkBoolean(telegram.notifyResolved, `${path}.notifyResolved`, errors);
  if (telegram.repeat !== undefined) {
    checkDuration(telegram.repeat, `${path}.repeat`, errors, true);
    const ms = typeof telegram.repeat === "string" ? tryParseDuration(telegram.repeat) : undefined;
    if (ms !== undefined && ms < MIN_REPEAT_MS) errors.push(`${path}.repeat: must be at least "5m" (or null for no reminders)`);
  }
  if (telegram.quietHours !== undefined && telegram.quietHours !== null) {
    const quiet = telegram.quietHours;
    if (!isObject(quiet)) return void errors.push(`${path}.quietHours: must be null or { "from": "23:00", "to": "07:00" }`);
    rejectUnknownKeys(quiet, ["from", "to"], `${path}.quietHours`, errors);
    for (const key of ["from", "to"] as const) {
      if (typeof quiet[key] !== "string" || !TIME_OF_DAY.test(quiet[key] as string)) errors.push(`${path}.quietHours.${key}: must be a time such as "23:00"`);
    }
  }
}

function checkCustomRule(rule: unknown, path: string, errors: Errors) {
  if (!isObject(rule)) return void errors.push(`${path}: must be an object`);
  rejectUnknownKeys(rule, ["id", "name", "service", "metric", "above", "below", "for", "severity"], path, errors);
  checkId(rule.id, `${path}.id`, errors);
  if (typeof rule.id === "string" && DEFAULT_RULE_IDS.includes(rule.id)) errors.push(`${path}.id: "${rule.id}" is the id of a default rule; pick another`);
  if (typeof rule.name !== "string" || rule.name.trim() === "") errors.push(`${path}.name: must be a non-empty string`);
  else if (rule.name.length > MAX_NAME_LENGTH) errors.push(`${path}.name: must be at most ${MAX_NAME_LENGTH} characters`);
  if (!isMetricId(rule.metric)) {
    errors.push(`${path}.metric: must be one of ${[...METRICS_BY_ID.keys()].join(", ")}`);
  } else if (rule.service !== undefined && METRICS_BY_ID.get(rule.metric)!.scope === "host") {
    errors.push(`${path}.service: ${rule.metric} is a host metric; remove "service"`);
  }
  if (rule.service !== undefined) checkId(rule.service, `${path}.service`, errors);
  const hasAbove = rule.above !== undefined;
  const hasBelow = rule.below !== undefined;
  if (hasAbove === hasBelow) errors.push(`${path}: needs exactly one of "above" or "below"`);
  const metric = isMetricId(rule.metric) ? rule.metric : undefined;
  if (hasAbove) checkThreshold(rule.above, metric, `${path}.above`, errors);
  if (hasBelow) checkThreshold(rule.below, metric, `${path}.below`, errors);
  if (rule.for !== undefined) checkDuration(rule.for, `${path}.for`, errors, true);
  checkSeverity(rule.severity, `${path}.severity`, errors);
}

function checkOverride(override: unknown, path: string, errors: Errors, ruleMetrics: ReadonlyMap<string, MetricId | undefined>) {
  if (!isObject(override)) return void errors.push(`${path}: must be an object`);
  rejectUnknownKeys(override, ["rule", "service", "enabled", "threshold", "for", "severity"], path, errors);
  if (typeof override.rule !== "string" || !ruleMetrics.has(override.rule)) {
    errors.push(`${path}.rule: must be a default rule (${DEFAULT_RULE_IDS.join(", ")}) or the id of a rule in "rules"`);
  }
  if (override.service !== undefined) checkId(override.service, `${path}.service`, errors);
  if (override.enabled !== undefined) checkBoolean(override.enabled, `${path}.enabled`, errors);
  if (override.threshold !== undefined) {
    if (typeof override.rule === "string" && FIXED_THRESHOLD_RULE_IDS.includes(override.rule)) {
      errors.push(`${path}.threshold: "${override.rule}" has no threshold to change (use "enabled" or "for")`);
    } else {
      checkThreshold(override.threshold, typeof override.rule === "string" ? ruleMetrics.get(override.rule) : undefined, `${path}.threshold`, errors);
    }
  }
  if (override.for !== undefined) checkDuration(override.for, `${path}.for`, errors, true);
  if (override.severity !== undefined) checkSeverity(override.severity, `${path}.severity`, errors);
}

function checkMute(mute: unknown, path: string, errors: Errors) {
  if (!isObject(mute)) return void errors.push(`${path}: must be an object`);
  rejectUnknownKeys(mute, ["rule", "service", "until", "createdAt"], path, errors);
  if (mute.rule !== undefined) checkId(mute.rule, `${path}.rule`, errors);
  if (mute.service !== undefined) checkId(mute.service, `${path}.service`, errors);
  if (!("until" in mute)) errors.push(`${path}.until: is required (an ISO time, or null for "until resolved")`);
  else if (mute.until !== null) checkIso(mute.until, `${path}.until`, errors);
  if (mute.createdAt !== undefined) checkIso(mute.createdAt, `${path}.createdAt`, errors);
}

/** Validates a parsed alerts.json. The value is returned unchanged (defaults are filled in by `resolveAlertsConfig`). */
export function validateAlertsConfig(input: unknown): ValidationResult<AlertsConfig> {
  const errors: Errors = [];
  if (!isObject(input)) return { ok: false, errors: ['(root): must be an object with "version": 2'] };
  rejectUnknownKeys(input, ["version", "defaults", "channels", "overrides", "rules", "mutes"], "(root)", errors);
  if (input.version !== 2) errors.push("version: must be 2");
  if (input.defaults !== undefined) checkBoolean(input.defaults, "defaults", errors);
  if (input.channels !== undefined) checkChannels(input.channels, errors);

  const ruleMetrics = new Map<string, MetricId | undefined>(DEFAULT_RULES.map((rule) => [rule.id, rule.parts[0].metric]));
  if (input.rules !== undefined && checkArray(input.rules, "rules", errors)) {
    const seen = new Map<string, number>();
    input.rules.forEach((rule, index) => {
      const path = `rules[${index}]`;
      checkCustomRule(rule, path, errors);
      if (isObject(rule) && typeof rule.id === "string") {
        const first = seen.get(rule.id);
        if (first !== undefined) errors.push(`${path}.id: "${rule.id}" is already used by rules[${first}]`);
        else seen.set(rule.id, index);
        if (!ruleMetrics.has(rule.id)) ruleMetrics.set(rule.id, isMetricId(rule.metric) ? rule.metric : undefined);
      }
    });
  }
  if (input.overrides !== undefined && checkArray(input.overrides, "overrides", errors)) {
    input.overrides.forEach((override, index) => checkOverride(override, `overrides[${index}]`, errors, ruleMetrics));
  }
  if (input.mutes !== undefined && checkArray(input.mutes, "mutes", errors)) {
    input.mutes.forEach((mute, index) => checkMute(mute, `mutes[${index}]`, errors));
  }
  const cleaned = errors.map((message) => message.replace(/^\(root\)\./, ""));
  return cleaned.length ? { ok: false, errors: cleaned } : { ok: true, value: input as AlertsConfig };
}

/** Parses and validates alerts.json text; syntax errors are reported as "line L, column C: …". */
export function parseAlertsConfig(text: string): ValidationResult<AlertsConfig> {
  const parsed = parseJson(text);
  if (!parsed.ok) return { ok: false, errors: [`line ${parsed.line}, column ${parsed.column}: ${parsed.error}`] };
  return validateAlertsConfig(parsed.value);
}

// ---- the shared file ----

export function alertsConfigFile(dir: string = configDir()): ConfigFile<AlertsConfig> {
  return sharedConfigFile<AlertsConfig>({ fileName: ALERTS_FILE, validate: validateAlertsConfig, defaultValue: defaultAlertsConfig, dir });
}

/** The current alerts config (the default while alerts.json does not exist; the last valid one while it is invalid). Frozen. */
export function getAlertsConfig(): Promise<AlertsConfig> {
  return alertsConfigFile().get();
}

/** Validates and writes alerts.json (with a backup). Throws `ConfigValidationError` listing the problems. */
export function saveAlertsConfig(config: AlertsConfig): Promise<AlertsConfig> {
  return alertsConfigFile().save(config);
}

export function getAlertsConfigStatus(): ConfigFileStatus {
  return alertsConfigFile().status();
}
