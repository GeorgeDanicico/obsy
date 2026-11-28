import { checkReadAccess } from "@/lib/auth";
import { NextResponse } from "next/server";
import { buildHistory, defaultStatusDeps, parseHistoryParams } from "@/lib/status";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const headers = { "Cache-Control": "no-store" };

export async function GET(request: Request) {
  const access = checkReadAccess(request);
  if (!access.ok) return access.response;
  const deps = defaultStatusDeps();
  const parsed = parseHistoryParams(new URL(request.url).searchParams, deps.now());
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400, headers });
  try {
    const result = await buildHistory(parsed.query, deps);
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status, headers });
    return NextResponse.json(result.body, { headers });
  } catch {
    return NextResponse.json({ error: "History is temporarily unavailable" }, { status: 503, headers });
  }
}
