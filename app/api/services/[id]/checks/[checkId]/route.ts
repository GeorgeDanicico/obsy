import type { NextRequest } from "next/server";

import { removeCheck, updateCheck } from "@/lib/services/mutations";
import { guardedWrite } from "@/lib/services/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Context = { params: Promise<{ id: string; checkId: string }> };

/** Body: `{ patch, baseVersion? }`. Changing `type` replaces the check. Answers `{ service, check, version }`. */
export async function PUT(request: NextRequest, context: Context) {
  const { id, checkId } = await context.params;
  return guardedWrite(request, (body) => ({
    mutate: (config) => updateCheck(config, id, checkId, body.patch as never),
    pick: (saved) => {
      const service = saved.services.find((s) => s.id === id);
      return { service, check: service?.checks?.find((c) => c.id === checkId) };
    },
  }));
}

export async function DELETE(request: NextRequest, context: Context) {
  const { id, checkId } = await context.params;
  return guardedWrite(request, () => ({ mutate: (config) => removeCheck(config, id, checkId), pick: (saved) => ({ service: saved.services.find((s) => s.id === id) }) }), { withBody: false });
}
