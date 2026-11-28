import { checkWriteAccess } from "@/lib/auth";
import { applyTelegram, editAlertsConfig, type TelegramPatch } from "@/lib/alerts/edit";
import { fail, failure, isFailure, json, readObject, unknownKeys } from "../../alerts/_util";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const KEYS = ["enabled", "notifyResolved", "quietHours", "repeat"];

/** Updates only `channels.telegram` in alerts.json; every other part of the file is kept. */
export async function PUT(request: Request) {
  const access = checkWriteAccess(request, "settings-telegram");
  if (!access.ok) return access.response;
  const body = await readObject(request);
  if (!body) return fail(400, "The body must be a JSON object");
  const extra = unknownKeys(body, KEYS);
  if (extra.length) return fail(400, `Unknown field ${extra.join(", ")} (allowed: ${KEYS.join(", ")})`);

  const patch = Object.fromEntries(Object.entries(body).filter(([, value]) => value !== undefined)) as TelegramPatch;
  const result = await editAlertsConfig((config) => applyTelegram(config, patch));
  if (isFailure(result)) return failure(result);
  return json({ telegram: result.config.channels?.telegram });
}
