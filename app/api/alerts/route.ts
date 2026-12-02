import path from "node:path";
import { getAlertEngine } from "@/lib/alerts/runtime";
import { getAlertsConfig, getAlertsConfigStatus } from "@/lib/alerts/config";
import { METRICS } from "@/lib/alerts/metrics";
import { DEFAULT_RULES } from "@/lib/alerts/defaults";
import { configDir } from "@/lib/config/dir";
import { getServicesConfig } from "@/lib/config/services";
import { getStore } from "@/lib/store/store";
import { json } from "./_util";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const EVENT_LIMIT = 50;

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const service = params.get("service") || undefined;
  const state = params.get("state") || undefined;
  if (state !== undefined && state !== "firing" && state !== "resolved") return json({ error: 'state must be "firing" or "resolved"' }, 400);

  const engine = getAlertEngine();
  const config = await getAlertsConfig();
  const servicesConfig = await getServicesConfig().catch(() => null);
  const rules = engine.ruleInstances(servicesConfig ? { services: servicesConfig, alerts: config } : undefined);
  const labels = new Map(rules.flatMap((rule) => rule.instances.map((instance) => [instance.target, instance.targetLabel] as const)));
  const names = new Map(rules.map((rule) => [rule.id, rule.name]));
  let events: unknown[] = [];
  let eventsError: string | null = null;
  try {
    events = getStore(path.join(configDir(), "obsy.db"))
      .listAlertEvents({ limit: EVENT_LIMIT, ...(service ? { serviceId: service } : {}), ...(state ? { state } : {}) })
      .map((event) => ({ ...event, ruleName: names.get(event.ruleId) ?? event.ruleId, targetLabel: labels.get(event.target) ?? event.target }));
  } catch (error) {
    eventsError = error instanceof Error ? error.message : "History is unavailable";
  }
  const services = (servicesConfig?.services ?? []).map((s) => ({ id: s.id, name: s.name }));

  return json({
    now: Date.now(),
    active: engine.activeAlerts(),
    rules,
    catalogue: METRICS,
    defaultRuleIds: DEFAULT_RULES.map((rule) => rule.id),
    services,
    config,
    configStatus: getAlertsConfigStatus(),
    events,
    eventsError,
  });
}
