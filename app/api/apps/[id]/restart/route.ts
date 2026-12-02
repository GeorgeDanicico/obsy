import { NextResponse, type NextRequest } from "next/server";
import { getCollector } from "@/lib/collector/collector";
import { restartApp } from "@/lib/collector/restart";
import { checkWriteAccess } from "@/lib/auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const access = checkWriteAccess(request, "restart");
  if (!access.ok) return access.response;

  const { id } = await context.params;
  const result = await restartApp(id);
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });

  // The UI reloads /api/metrics right after this: refresh the snapshot so it shows the new uptime.
  await getCollector().refresh().catch(() => {});

  return NextResponse.json(
    { restarted: result.app.id, container: result.app.container, at: new Date().toISOString() },
    { headers: { "Cache-Control": "no-store, max-age=0" } },
  );
}
