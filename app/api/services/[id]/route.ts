import type { NextRequest } from "next/server";

import { MutationError, removeService, updateService } from "@/lib/services/mutations";
import { guardedWrite } from "@/lib/services/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Context = { params: Promise<{ id: string }> };

/** Body: `{ patch, newId?, baseVersion? }`. `patch` is merged into the service; `null` removes an optional field. */
export async function PUT(request: NextRequest, context: Context) {
  const { id } = await context.params;
  return guardedWrite(request, (body) => {
    const newId = body.newId;
    if (newId !== undefined && typeof newId !== "string") throw new MutationError("invalid", ["newId: must be a string"]);
    return {
      mutate: (config) => updateService(config, id, body.patch as never, { newId }),
      pick: (saved) => ({ service: saved.services.find((s) => s.id === (newId ?? id)) }),
    };
  });
}

/** Version via `If-Match` or `?baseVersion=`. */
export async function DELETE(request: NextRequest, context: Context) {
  const { id } = await context.params;
  return guardedWrite(request, () => ({ mutate: (config) => removeService(config, id), pick: () => ({ removed: id }) }), { withBody: false });
}
