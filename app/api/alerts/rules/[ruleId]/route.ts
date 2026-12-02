import { checkWriteAccess } from "@/lib/auth";
import { deleteCustomRule, editAlertsConfig } from "@/lib/alerts/edit";
import { failure, isFailure, json } from "../../_util";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function DELETE(request: Request, context: { params: Promise<{ ruleId: string }> }) {
  const access = checkWriteAccess(request, "alerts-rule");
  if (!access.ok) return access.response;
  const { ruleId } = await context.params;
  const result = await editAlertsConfig((config) => deleteCustomRule(config, ruleId));
  if (isFailure(result)) return failure(result);
  return json({ deleted: ruleId });
}
