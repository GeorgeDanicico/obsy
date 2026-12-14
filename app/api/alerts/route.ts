import path from "node:path";
import { checkReadAccess } from "@/lib/auth";
import { getAlertEngine } from "@/lib/alerts/runtime";
import { getAlertsConfig, getAlertsConfigStatus, redactAlertsConfig } from "@/lib/alerts/config";
import { METRICS } from "@/lib/alerts/metrics";
import { DEFAULT_RULES } from "@/lib/alerts/defaults";
import { configDir } from "@/lib/config/dir";
import { getServicesConfig } from "@/lib/config/services";
import { getStore } from "@/lib/store/store";
import { json } from "./_util";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const EVENT_LIMIT = 50;
const firstLine = (message: string) => message.split("\n", 1)[0].trim();

export async function GET(request: Request) {
  const access = checkReadAccess(request);
  if (!access.ok) return access.response;
  const params = new URL(request.url).searchParams;
  const service = params.get("service") || undefined;
  const state = params.get("state") || undefined;
  if (state !== undefined && state !== "firing" && state !== "resolved") return json({ error: 'state must be "firing" or "resolved"' }, 400);

  const testParam = params.get("test") ?? "include";
  if (testParam !== "include" && testParam !== "exclude" && testParam !== "only") return json({ error: 'test must be "include", "exclude" or "only"' }, 400);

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
      .listAlertEvents({ limit: EVENT_LIMIT, ...(service ? { serviceId: service } : {}), ...(state ? { state } : {}), ...(testParam === "exclude" ? { test: false } : testParam === "only" ? { test: true } : {}) })
      .map((event) => ({ ...event, ruleName: names.get(event.ruleId) ?? (event.ruleId === "ai" || event.test ? firstLine(event.message) || event.ruleId : event.ruleId), targetLabel: labels.get(event.target) ?? (event.source === "ai" ? ((servicesConfig?.services ?? []).find((s) => s.id === event.target.split(":")[0])?.name ?? "Host") : event.target) }));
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
    config: redactAlertsConfig(config),
    configStatus: getAlertsConfigStatus(),
    events,
    eventsError,
  });
}
