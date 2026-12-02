// Expands the default rules, overrides and custom rules into (rule, target) instances for the current config.

import { mapServicesToApps } from "../collector/apps";
import { parseDuration, type Check, type Service, type ServicesConfig } from "../config/types";
import type { AlertMute, ResolvedAlertsConfig } from "./config";
import { DEFAULT_RULES, type MessageInput, type PartFilter, type RulePart } from "./defaults";
import { metricDefinition, type MetricId, type MetricScope, type TargetRef } from "./metrics";
import type { Comparison, Severity } from "./types";

export const HOST_TARGET = "host";

export type RuleInstance = {
  /** `<ruleId> <target>`: unique per instance. */
  key: string;
  ruleId: string;
  ruleName: string;
  source: "default" | "custom";
  target: string;
  targetLabel: string;
  /** Undefined for host rules. */
  serviceId?: string;
  serviceName?: string;
  ref: TargetRef;
  link: string;
  metric: MetricId;
  comparison: Comparison;
  threshold: number;
  for: string | null;
  forMs: number;
  severity: Severity;
  enabled: boolean;
  message?: (input: MessageInput) => string;
};

export type ExpandedRule = {
  id: string;
  name: string;
  source: "default" | "custom";
  metric: MetricId;
  scope: MetricScope;
  comparison: Comparison;
  /** After rule-wide overrides (service overrides show on the instances). */
  threshold: number;
  for: string | null;
  severity: Severity;
  enabled: boolean;
  thresholdEditable: boolean;
  /** Limited to one service (custom rules). */
  service?: string;
  instances: RuleInstance[];
};

export const instanceKey = (ruleId: string, target: string) => `${ruleId} ${target}`;
const forMsOf = (value: string | null) => (value === null ? 0 : parseDuration(value));

type Target = { target: string; label: string; serviceId?: string; serviceName?: string; ref: TargetRef; link: string };

function targetsFor(scope: MetricScope, filter: PartFilter | undefined, services: readonly Service[], containerNames: ReadonlyMap<string, string>, hostname: string): Target[] {
  if (scope === "host") return [{ target: HOST_TARGET, label: `Host (${hostname})`, ref: { kind: "host" }, link: "/host" }];
  const out: Target[] = [];
  for (const service of services) {
    const base = { serviceId: service.id, serviceName: service.name, link: `/services/${service.id}` };
    if (scope === "service") {
      if (filter?.service && !filter.service(service)) continue;
      out.push({ ...base, target: service.id, label: service.name, ref: { kind: "service", serviceId: service.id } });
    } else if (scope === "container") {
      for (const container of service.containers ?? []) {
        if (filter?.container && !filter.container(container, service)) continue;
        out.push({
          ...base,
          target: `${service.id}:${container.name}`,
          label: containerNames.get(container.name) ?? `${service.name} (${container.name})`,
          ref: { kind: "container", serviceId: service.id, container: container.name },
        });
      }
    } else {
      const containerSet = new Set((service.containers ?? []).map((container) => container.name));
      for (const check of service.checks ?? []) {
        if (filter?.check && !filter.check(check, service)) continue;
        // A check id that equals a container name of the same service would share its target: keep them apart.
        const target = containerSet.has(check.id) ? `${service.id}:check-${check.id}` : `${service.id}:${check.id}`;
        out.push({ ...base, target, label: `${service.name} · check ${check.id}`, ref: { kind: "check", serviceId: service.id, checkId: check.id, check: check as Check } });
      }
    }
  }
  return out;
}

type Overridable = { enabled: boolean; threshold: number; for: string | null; severity: Severity };

function applyOverrides(ruleId: string, serviceKey: string | null, value: Overridable, config: ResolvedAlertsConfig, thresholdEditable: boolean): Overridable {
  const next = { ...value };
  const relevant = config.overrides.filter((override) => override.rule === ruleId);
  // Rule-wide first, then per service; later entries win within each group.
  const ordered = [...relevant.filter((override) => override.service === undefined), ...(serviceKey === null ? [] : relevant.filter((override) => override.service === serviceKey))];
  for (const override of ordered) {
    if (override.enabled !== undefined) next.enabled = override.enabled;
    if (override.threshold !== undefined && thresholdEditable) next.threshold = override.threshold;
    if (override.for !== undefined) next.for = override.for;
    if (override.severity !== undefined) next.severity = override.severity;
  }
  return next;
}

/** Every rule with its instances for the current services and alerts config (disabled ones included, `enabled: false`). */
export function expandRules(services: ServicesConfig, config: ResolvedAlertsConfig, hostname: string): ExpandedRule[] {
  const containerNames = new Map(mapServicesToApps(services).map((app) => [app.container, app.name]));
  const rules: ExpandedRule[] = [];

  const build = (
    meta: { id: string; name: string; source: "default" | "custom"; severity: Severity; thresholdEditable: boolean; enabled: boolean; service?: string },
    parts: readonly RulePart[],
  ) => {
    const primary = parts[0];
    const ruleWide = applyOverrides(meta.id, null, { enabled: meta.enabled, threshold: primary.threshold, for: primary.for, severity: meta.severity }, config, meta.thresholdEditable);
    const scoped = meta.service ? services.services.filter((service) => service.id === meta.service) : services.services;
    const instances: RuleInstance[] = [];
    const seen = new Set<string>();
    for (const part of parts) {
      const scope = part.scope ?? metricDefinition(part.metric).scope;
      for (const target of targetsFor(scope, part.filter, scoped, containerNames, hostname)) {
        if (seen.has(target.target)) continue;
        seen.add(target.target);
        const effective = applyOverrides(
          meta.id,
          target.serviceId ?? HOST_TARGET,
          { enabled: meta.enabled, threshold: part.threshold, for: part.for, severity: meta.severity },
          config,
          meta.thresholdEditable,
        );
        instances.push({
          key: instanceKey(meta.id, target.target),
          ruleId: meta.id,
          ruleName: meta.name,
          source: meta.source,
          target: target.target,
          targetLabel: target.label,
          ...(target.serviceId !== undefined ? { serviceId: target.serviceId, serviceName: target.serviceName } : {}),
          ref: target.ref,
          link: target.link,
          metric: part.metric,
          comparison: part.comparison,
          threshold: effective.threshold,
          for: effective.for,
          forMs: forMsOf(effective.for),
          severity: effective.severity,
          enabled: effective.enabled,
          ...(part.message ? { message: part.message } : {}),
        });
      }
    }
    rules.push({
      id: meta.id,
      name: meta.name,
      source: meta.source,
      metric: primary.metric,
      scope: primary.scope ?? metricDefinition(primary.metric).scope,
      comparison: primary.comparison,
      threshold: ruleWide.threshold,
      for: ruleWide.for,
      severity: ruleWide.severity,
      enabled: ruleWide.enabled,
      thresholdEditable: meta.thresholdEditable,
      ...(meta.service ? { service: meta.service } : {}),
      instances,
    });
  };

  for (const rule of DEFAULT_RULES) {
    build({ id: rule.id, name: rule.name, source: "default", severity: rule.severity, thresholdEditable: rule.thresholdEditable, enabled: config.defaults }, rule.parts);
  }
  for (const rule of config.rules) {
    const comparison: Comparison = rule.above !== undefined ? "above" : "below";
    build(
      { id: rule.id, name: rule.name, source: "custom", severity: rule.severity, thresholdEditable: true, enabled: true, ...(rule.service ? { service: rule.service } : {}) },
      [{ metric: rule.metric, comparison, threshold: (rule.above ?? rule.below)!, for: rule.for ?? null }],
    );
  }
  return rules;
}

/** Whether a mute covers an instance at `now`. `startedAt` is when the instance's current episode began (if any). */
export function muteCovers(mute: AlertMute, instance: Pick<RuleInstance, "ruleId" | "serviceId">, now: number, startedAt: number | undefined): boolean {
  if (mute.rule !== undefined && mute.rule !== instance.ruleId) return false;
  if (mute.service !== undefined && mute.service !== (instance.serviceId ?? HOST_TARGET)) return false;
  if (mute.until !== null) return Date.parse(mute.until) > now;
  // "Until resolved": with createdAt, only episodes that had started by then.
  if (mute.createdAt === undefined) return true;
  return startedAt !== undefined && startedAt <= Date.parse(mute.createdAt);
}

export function isMuted(
  instance: Pick<RuleInstance, "ruleId" | "serviceId">,
  mutes: readonly AlertMute[],
  services: ServicesConfig,
  now: number,
  startedAt: number | undefined,
): boolean {
  if (instance.serviceId !== undefined && services.services.find((service) => service.id === instance.serviceId)?.alerts?.mute === true) return true;
  return mutes.some((mute) => muteCovers(mute, instance, now, startedAt));
}
