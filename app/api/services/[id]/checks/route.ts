import type { NextRequest } from "next/server";

import { addCheck } from "@/lib/services/mutations";
import { guardedWrite } from "@/lib/services/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Body: `{ check, baseVersion? }` (check id generated when missing). Answers `{ service, check, version }`. */
export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  return guardedWrite(request, (body) => ({
    mutate: (config) => addCheck(config, id, body.check as never),
    pick: (saved) => {
      const service = saved.services.find((s) => s.id === id);
      return { service, check: service?.checks?.[service.checks.length - 1] };
    },
  }));
}
