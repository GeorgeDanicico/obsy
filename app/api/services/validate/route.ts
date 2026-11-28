import type { NextRequest } from "next/server";

import { rejectBearer } from "@/lib/auth";
import { addService, updateService } from "@/lib/services/mutations";
import { dryRun } from "@/lib/services/store";
import { json, readBody } from "@/lib/services/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Dry-run for the form; writes nothing, so no write guard, but browser only (its errors describe services.json).
 * Body: `{ service, replaceId? }`.
 * Without `replaceId` the service is validated as an addition; with it, as a full replacement of that service.
 * Always 200 `{ valid, errors }` (400 only for bad JSON).
 */
export async function POST(request: NextRequest) {
  const access = rejectBearer(request);
  if (!access.ok) return access.response;
  const read = await readBody(request);
  if (!read.ok) return read.response;
  const { service, replaceId } = read.body;
  if (replaceId !== undefined && typeof replaceId !== "string") return json({ valid: false, errors: ["replaceId: must be a string"] });
  const errors = await dryRun((config) => {
    if (typeof replaceId !== "string") return addService(config, service as never);
    if (typeof service !== "object" || service === null || Array.isArray(service)) return addService(config, service as never); // reports "must be an object"
    const { id, ...rest } = service as Record<string, unknown>;
    const existing = config.services.find((s) => s.id === replaceId);
    // Replace: null out every current field, then apply the new ones, so removed fields really go.
    const clear = Object.fromEntries(Object.keys(existing ?? {}).filter((k) => k !== "id").map((k) => [k, null]));
    return updateService(config, replaceId, { ...clear, ...rest } as never, { newId: typeof id === "string" ? id : undefined });
  });
  return json({ valid: errors.length === 0, errors });
}
