import { NextResponse } from "next/server";

import { defaultAiEventDeps, handleAiEventPost, handleAlertEventsGet } from "@/lib/alerts/ai-events";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Read access (browser, or Bearer OBSY_API_TOKEN). Query: limit, service, state=firing|resolved, source=engine|ai. */
export async function GET(request: Request) {
  return handleAlertEventsGet(request, await defaultAiEventDeps());
}

/** Raise or resolve an AI event. Bearer OBSY_AI_TOKEN only. Body: { severity, title, message, serviceId?, dedupeKey?, resolve? }. */
export async function POST(request: Request) {
  try {
    return await handleAiEventPost(request, await defaultAiEventDeps());
  } catch (error) {
    console.error("[obsy] AI event failed:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500, headers: { "Cache-Control": "no-store" } });
  }
}
