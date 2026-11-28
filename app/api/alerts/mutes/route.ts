import { checkWriteAccess } from "@/lib/auth";
import { getServicesConfig } from "@/lib/config/services";
import { addMute, editAlertsConfig, knownServices, MUTE_DURATIONS, removeMute, type MuteDuration } from "@/lib/alerts/edit";
import { fail, failure, isFailure, json, optionalString, readObject, unknownKeys } from "../_util";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function scopeOf(body: Record<string, unknown>) {
  const rule = optionalString(body, "rule");
  const service = optionalString(body, "service");
  if (rule === null || service === null) return null;
  return { ...(rule !== undefined ? { rule } : {}), ...(service !== undefined ? { service } : {}) };
}

export async function POST(request: Request) {
  const access = checkWriteAccess(request, "alerts-mute");
  if (!access.ok) return access.response;
  const body = await readObject(request);
  if (!body) return fail(400, "The body must be a JSON object");
  const extra = unknownKeys(body, ["rule", "service", "duration"]);
  if (extra.length) return fail(400, `Unknown field ${extra.join(", ")}`);
  const scope = scopeOf(body);
  if (!scope) return fail(400, "rule and service must be ids");
  const duration = body.duration;
  if (typeof duration !== "string" || (duration !== "resolved" && !(duration in MUTE_DURATIONS))) return fail(400, 'duration must be "1h", "8h", "24h" or "resolved"');

  const known = knownServices(await getServicesConfig().catch(() => null));
  const result = await editAlertsConfig((config, now) => addMute(config, scope, duration as MuteDuration, now, known));
  if (isFailure(result)) return failure(result);
  return json({ mute: result.result, mutes: result.config.mutes ?? [] }, 201);
}

export async function DELETE(request: Request) {
  const access = checkWriteAccess(request, "alerts-mute");
  if (!access.ok) return access.response;
  const body = await readObject(request);
  if (!body) return fail(400, "The body must be a JSON object");
  const extra = unknownKeys(body, ["rule", "service"]);
  if (extra.length) return fail(400, `Unknown field ${extra.join(", ")}`);
  const scope = scopeOf(body);
  if (!scope) return fail(400, "rule and service must be ids");

  const result = await editAlertsConfig((config) => removeMute(config, scope));
  if (isFailure(result)) return failure(result);
  return json({ removed: result.result, mutes: result.config.mutes ?? [] });
}
