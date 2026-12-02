import { checkReadAccess } from "@/lib/auth";
import { NextResponse } from "next/server";
import { buildStatus, defaultStatusDeps } from "@/lib/status";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const headers = { "Cache-Control": "no-store" };

export async function GET(request: Request) {
  const access = checkReadAccess(request);
  if (!access.ok) return access.response;
  try {
    return NextResponse.json(await buildStatus(defaultStatusDeps()), { headers });
  } catch {
    return NextResponse.json({ error: "Status is temporarily unavailable" }, { status: 503, headers });
  }
}
