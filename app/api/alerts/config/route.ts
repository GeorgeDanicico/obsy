import { checkWriteAccess } from "@/lib/auth";
import { ConfigValidationError } from "@/lib/config/file-store";
import { saveAlertsConfig } from "@/lib/alerts/config";
import { fail, json, readObject } from "../_util";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function PUT(request: Request) {
  const access = checkWriteAccess(request, "alerts-config");
  if (!access.ok) return access.response;
  const body = await readObject(request);
  if (!body) return fail(400, "The body must be a JSON object (the whole alerts.json)");
  try {
    return json({ config: await saveAlertsConfig(body as never) });
  } catch (error) {
    if (error instanceof ConfigValidationError) return fail(422, error.message, error.errors);
    throw error;
  }
}
