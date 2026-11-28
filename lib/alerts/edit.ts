// Server-side edits of alerts.json for the Alerts and Settings pages: small, pure functions on a cloned config,
// plus `editAlertsConfig`, which serializes read-modify-write cycles so two clicks never lose an update.

import { ConfigValidationError } from "../config/file-store";
import { getAlertsConfig, getAlertsConfigStatus, saveAlertsConfig, type AlertMute, type AlertOverride, type AlertsConfig, type CustomRule, type TelegramChannel } from "./config";
import { DEFAULT_RULE_IDS } from "./defaults";
import type { Severity } from "./types";

export type EditFailure = { status: number; error: string; errors?: string[] };

/** Thrown by edit functions for a request that cannot be applied (maps to an HTTP status). */
export class EditError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "EditError";
  }
}

export const MUTE_DURATIONS = { "1h": 3_600_000, "8h": 8 * 3_600_000, "24h": 24 * 3_600_000 } as const;
export type MuteDuration = keyof typeof MUTE_DURATIONS | "resolved";

let queue: Promise<unknown> = Promise.resolve();

/**
 * Applies `edit` to a clone of the current alerts.json, prunes expired mutes and saves it. Edits run one at a
 * time. Refuses (409) while the file on disk is invalid, so a hand-edited file is never overwritten silently.
 */
export function editAlertsConfig<T>(edit: (config: AlertsConfig, now: number) => T, now: () => number = Date.now): Promise<{ config: AlertsConfig; result: T } | EditFailure> {
  const run = async (): Promise<{ config: AlertsConfig; result: T } | EditFailure> => {
    const current = await getAlertsConfig();
    const status = getAlertsConfigStatus();
    if (status.lastError) return { status: 409, error: `alerts.json on disk is invalid (${status.lastError.message}); fix or restore it before editing here` };
    const draft = structuredClone(current) as AlertsConfig;
    try {
      const at = now();
      const result = edit(draft, at);
      pruneMutes(draft, at);
      const config = await saveAlertsConfig(draft);
      return { config, result };
    } catch (error) {
      if (error instanceof EditError) return { status: error.status, error: error.message };
      if (error instanceof ConfigValidationError) return { status: 422, error: error.message, errors: error.errors };
      throw error;
    }
  };
  const next = queue.then(run, run);
  queue = next.catch(() => {});
  return next;
}

export function ruleIdsOf(config: AlertsConfig): Set<string> {
  return new Set<string>([...DEFAULT_RULE_IDS, ...(config.rules ?? []).map((rule) => rule.id)]);
}

// ---- overrides ----

export type OverridePatch = { enabled?: boolean | null; threshold?: number | null; for?: string | null; severity?: Severity | null };
const OVERRIDE_FIELDS = ["enabled", "threshold", "for", "severity"] as const;

/** Changes the override of (rule, service). `null` removes a field; an override left without fields is removed. */
export function applyOverride(config: AlertsConfig, ruleId: string, service: string | undefined, patch: OverridePatch): void {
  if (!ruleIdsOf(config).has(ruleId)) throw new EditError(404, `Unknown rule "${ruleId}"`);
  const overrides = (config.overrides ??= []);
  let index = overrides.findIndex((override) => override.rule === ruleId && override.service === service);
  if (index < 0) {
    overrides.push({ rule: ruleId, ...(service !== undefined ? { service } : {}) });
    index = overrides.length - 1;
  }
  const override = overrides[index] as Record<string, unknown>;
  for (const field of OVERRIDE_FIELDS) {
    const value = patch[field];
    if (value === undefined) continue;
    if (value === null) delete override[field];
    else override[field] = value;
  }
  if (!OVERRIDE_FIELDS.some((field) => override[field] !== undefined)) overrides.splice(index, 1);
}

// ---- custom rules ----

export type CustomRuleInput = Omit<CustomRule, "id"> & { id?: string };

const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50) || "rule";

/** Creates a custom rule (generating an id from its name) or replaces the one with the given id. Returns the rule and whether it was created. */
export function upsertCustomRule(config: AlertsConfig, input: CustomRuleInput): { rule: CustomRule; created: boolean } {
  const rules = (config.rules ??= []);
  let id = input.id;
  if (id === undefined) {
    const taken = ruleIdsOf(config);
    const base = slug(input.name);
    id = base;
    for (let n = 2; taken.has(id); n += 1) id = `${base}-${n}`;
  }
  const rule = { ...input, id } as CustomRule;
  const index = rules.findIndex((existing) => existing.id === id);
  if (index >= 0) rules[index] = rule;
  else rules.push(rule);
  return { rule, created: index < 0 };
}

/** Removes a custom rule with its overrides and mutes. Default rules cannot be deleted (turn them off instead). */
export function deleteCustomRule(config: AlertsConfig, ruleId: string): void {
  if ((DEFAULT_RULE_IDS as readonly string[]).includes(ruleId)) throw new EditError(400, `"${ruleId}" is a default rule; turn it off instead of deleting it`);
  const index = (config.rules ?? []).findIndex((rule) => rule.id === ruleId);
  if (index < 0) throw new EditError(404, `No custom rule "${ruleId}"`);
  config.rules!.splice(index, 1);
  config.overrides = (config.overrides ?? []).filter((override) => override.rule !== ruleId);
  config.mutes = (config.mutes ?? []).filter((mute) => mute.rule !== ruleId);
}

// ---- mutes ----

export function pruneMutes(config: AlertsConfig, now: number): void {
  if (!config.mutes) return;
  config.mutes = config.mutes.filter((mute) => mute.until === null || Date.parse(mute.until) > now);
}

const sameTarget = (mute: AlertMute, rule: string | undefined, service: string | undefined) => mute.rule === rule && mute.service === service;

/** Adds a mute for a rule and/or a service, replacing an earlier one for the same scope. */
export function addMute(config: AlertsConfig, scope: { rule?: string; service?: string }, duration: MuteDuration, now: number): AlertMute {
  if (scope.rule !== undefined && !ruleIdsOf(config).has(scope.rule)) throw new EditError(404, `Unknown rule "${scope.rule}"`);
  const mute: AlertMute = {
    ...(scope.rule !== undefined ? { rule: scope.rule } : {}),
    ...(scope.service !== undefined ? { service: scope.service } : {}),
    until: duration === "resolved" ? null : new Date(now + MUTE_DURATIONS[duration]).toISOString(),
    createdAt: new Date(now).toISOString(),
  };
  config.mutes = [...(config.mutes ?? []).filter((existing) => !sameTarget(existing, scope.rule, scope.service)), mute];
  return mute;
}

export function removeMute(config: AlertsConfig, scope: { rule?: string; service?: string }): number {
  const before = config.mutes?.length ?? 0;
  config.mutes = (config.mutes ?? []).filter((mute) => !sameTarget(mute, scope.rule, scope.service));
  return before - config.mutes.length;
}

// ---- telegram channel ----

export type TelegramPatch = { enabled?: boolean; notifyResolved?: boolean; quietHours?: { from: string; to: string } | null; repeat?: string | null };

export function applyTelegram(config: AlertsConfig, patch: TelegramPatch): void {
  const channels = (config.channels ??= {});
  const telegram = (channels.telegram ??= { enabled: true }) as TelegramChannel;
  Object.assign(telegram, patch);
}
