import type { NextRequest } from "next/server";

import { rejectBearer } from "@/lib/auth";

import { getServicesConfig, getServicesConfigStatus } from "@/lib/config";
import { addService } from "@/lib/services/mutations";
import { guardedWrite, json } from "@/lib/services/http";
import { configVersion } from "@/lib/services/store";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request) {
  const access = rejectBearer(request);
  if (!access.ok) return access.response;
  const config = await getServicesConfig();
  return json({ config, status: getServicesConfigStatus(), version: configVersion(config) });
}

/** Body: `{ service, baseVersion? }` (id generated from the name when missing). Answers `{ service, version }`. */
export async function POST(request: NextRequest) {
  return guardedWrite(request, (body) => ({
    mutate: (config) => addService(config, body.service as never),
    pick: (saved) => ({ service: saved.services[saved.services.length - 1] }),
  }));
}
