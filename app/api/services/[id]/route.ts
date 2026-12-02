import type { NextRequest } from "next/server";

import { getAlertsConfig } from "@/lib/alerts/config";
import { editAlertsConfig, renameServiceReferences } from "@/lib/alerts/edit";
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
      // A rename moves the service's overrides, custom rules and mutes in alerts.json along, or they would silently stop applying.
      after: async () => {
        if (newId === undefined || newId === id) return {};
        try {
          // Nothing to move: leave alerts.json alone (no write, no backup).
          if (renameServiceReferences(structuredClone(await getAlertsConfig()) as never, id, newId) === 0) return { alertsUpdated: 0 };
          const result = await editAlertsConfig((alerts) => renameServiceReferences(alerts, id, newId));
          if ("status" in result) return { warning: `Renamed, but alerts.json still refers to "${id}": ${result.error}` };
          return { alertsUpdated: result.result };
        } catch (error) {
          return { warning: `Renamed, but alerts.json still refers to "${id}": ${error instanceof Error ? error.message : String(error)}` };
        }
      },
    };
  });
}

/** Version via `If-Match` or `?baseVersion=`. */
export async function DELETE(request: NextRequest, context: Context) {
  const { id } = await context.params;
  return guardedWrite(request, () => ({ mutate: (config) => removeService(config, id), pick: () => ({ removed: id }) }), { withBody: false });
}
