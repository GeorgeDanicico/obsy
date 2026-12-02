import { checkReadAccess } from "@/lib/auth";
import { NextResponse } from "next/server";
import { startCollector } from "@/lib/collector/collector";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request) {
  const access = checkReadAccess(request);
  if (!access.ok) return access.response;
  try {
    // Normally started by instrumentation.ts; starting here too covers dev-server quirks. Idempotent.
    const metrics = await startCollector().getMetrics();
    return NextResponse.json(metrics, {
      headers: { "Cache-Control": "no-store, max-age=0" },
    });
  } catch {
    return NextResponse.json({ error: "Metrics are temporarily unavailable" }, { status: 503 });
  }
}
