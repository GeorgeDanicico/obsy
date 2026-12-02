import { checkWriteAccess } from "@/lib/auth";
import { getServicesConfig } from "@/lib/config/services";
import { applyOverride, editAlertsConfig, knownServices, type OverridePatch } from "@/lib/alerts/edit";
import { SEVERITIES } from "@/lib/alerts/types";
import { fail, failure, isFailure, json, optionalString, readObject, unknownKeys } from "../../../_util";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const KEYS = ["service", "enabled", "threshold", "for", "severity"];

export async function POST(request: Request, context: { params: Promise<{ ruleId: string }> }) {
  const access = checkWriteAccess(request, "alerts-override");
  if (!access.ok) return access.response;
  const { ruleId } = await context.params;
  const body = await readObject(request);
  if (!body) return fail(400, "The body must be a JSON object");
  const extra = unknownKeys(body, KEYS);
  if (extra.length) return fail(400, `Unknown field ${extra.join(", ")} (allowed: ${KEYS.join(", ")})`);

  const service = optionalString(body, "service");
  if (service === null) return fail(400, "service must be a service id");
  const patch: OverridePatch = {};
  const { enabled, threshold, for: duration, severity } = body;
  if (enabled !== undefined) {
    if (enabled !== null && typeof enabled !== "boolean") return fail(400, "enabled must be true, false or null");
    patch.enabled = enabled;
  }
  if (threshold !== undefined) {
    if (threshold !== null && (typeof threshold !== "number" || !Number.isFinite(threshold))) return fail(400, "threshold must be a number or null");
    patch.threshold = threshold;
  }
  if (duration !== undefined) {
    if (duration !== null && typeof duration !== "string") return fail(400, 'for must be a duration such as "5m", or null');
    patch.for = duration;
  }
  if (severity !== undefined) {
    if (severity !== null && !SEVERITIES.includes(severity as never)) return fail(400, 'severity must be "info", "warning", "critical" or null');
    patch.severity = severity as OverridePatch["severity"];
  }

  const known = knownServices(await getServicesConfig().catch(() => null));
  const result = await editAlertsConfig((config) => applyOverride(config, ruleId, service, patch, known));
  if (isFailure(result)) return failure(result);
  return json({ overrides: result.config.overrides ?? [] });
}
