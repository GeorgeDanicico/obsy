import { checkWriteAccess } from "@/lib/auth";
import { redactAlertsConfig } from "@/lib/alerts/config";
import { replaceAlertsConfig } from "@/lib/alerts/edit";
import { fail, failure, isFailure, json, readObject } from "../_util";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function PUT(request: Request) {
  const access = checkWriteAccess(request, "alerts-config");
  if (!access.ok) return access.response;
  const body = await readObject(request);
  if (!body) return fail(400, "The body must be a JSON object (the whole alerts.json)");
  const result = await replaceAlertsConfig(body as never);
  if (isFailure(result)) return failure(result);
  return json({ config: redactAlertsConfig(result.config) });
}
