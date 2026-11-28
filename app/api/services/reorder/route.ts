import type { NextRequest } from "next/server";

import { reorderServices } from "@/lib/services/mutations";
import { guardedWrite } from "@/lib/services/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Body: `{ ids: string[], baseVersion? }` listing every service id in the new order. */
export async function POST(request: NextRequest) {
  return guardedWrite(request, (body) => ({
    mutate: (config) => reorderServices(config, body.ids as string[]),
    pick: (saved) => ({ config: saved }),
  }));
}
