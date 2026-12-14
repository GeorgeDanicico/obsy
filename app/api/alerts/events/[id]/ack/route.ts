import { checkWriteAccess } from "@/lib/auth";
import { getAlertEngine } from "@/lib/alerts/runtime";
import { json } from "../../../_util";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Acknowledge an alert event from the web UI. Idempotent: a second ack answers `changed: false`. Telegram messages are edited by the engine's ack listener. */
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const access = checkWriteAccess(request, "alerts-ack");
  if (!access.ok) return access.response;
  const { id } = await context.params;
  const result = getAlertEngine().ack(id, { by: access.login ?? "web", source: "web" });
  if (!result.ok) return result.error === "not-found" ? json({ error: "Alert event not found" }, 404) : json({ error: "History is unavailable" }, 503);
  return json({ event: result.event, changed: result.changed });
}
