import { checkWriteAccess } from "@/lib/auth";
import { getServicesConfig } from "@/lib/config/services";
import { editAlertsConfig, knownServices, upsertCustomRule, type CustomRuleInput } from "@/lib/alerts/edit";
import { fail, failure, isFailure, json, readObject, unknownKeys } from "../_util";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const KEYS = ["id", "name", "service", "metric", "above", "below", "for", "severity"];

/** Creates a custom rule (no `id`: one is generated from the name) or replaces the one with that `id`. */
export async function POST(request: Request) {
  const access = checkWriteAccess(request, "alerts-rule");
  if (!access.ok) return access.response;
  const body = await readObject(request);
  if (!body) return fail(400, "The body must be a JSON object");
  const extra = unknownKeys(body, KEYS);
  if (extra.length) return fail(400, `Unknown field ${extra.join(", ")} (allowed: ${KEYS.join(", ")})`);

  // Shape and values are validated by the alerts.json validator (422 with path-style messages).
  const known = knownServices(await getServicesConfig().catch(() => null));
  const result = await editAlertsConfig((config) => upsertCustomRule(config, body as unknown as CustomRuleInput, known));
  if (isFailure(result)) return failure(result);
  return json({ rule: result.result.rule }, result.result.created ? 201 : 200);
}
