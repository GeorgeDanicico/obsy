import { checkWriteAccess } from "@/lib/auth";
import { getAlertEngine } from "@/lib/alerts/runtime";
import { json } from "../_util";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: Request) {
  const access = checkWriteAccess(request, "alerts-test");
  if (!access.ok) return access.response;
  const engine = getAlertEngine();
  const results = await engine.test("firing");
  // A notifier that is not configured or switched off skips silently: say so, so "ok" is not misread as "sent".
  return json({ results, telegram: engine.telegram.status() });
}
