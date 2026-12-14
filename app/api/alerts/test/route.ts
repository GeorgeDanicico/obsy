import { checkWriteAccess } from "@/lib/auth";
import { getAlertEngine } from "@/lib/alerts/runtime";
import { getAlertsConfig } from "@/lib/alerts/config";
import { getServicesConfig } from "@/lib/config/services";
import type { TestAlertRequest } from "@/lib/alerts/engine";
import { MAX_BODY_BYTES, readCapped } from "@/lib/alerts/ai-events";
import { json, unknownKeys } from "../_util";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const KEYS = ["kind", "ruleId", "target", "severity", "source", "eventId"] as const;
const TOO_LARGE = Symbol("too-large");
const bad = (error: string) => json({ error }, 400);

/** Validates the optional body; a string is an error message. An empty body means a plain firing test. */
async function parseBody(request: Request): Promise<TestAlertRequest | string | typeof TOO_LARGE> {
  const text = await readCapped(request, MAX_BODY_BYTES);
  if (text === null) return TOO_LARGE;
  if (text.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "Body must be a JSON object";
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return "Body must be a JSON object";
  const body = parsed as Record<string, unknown>;
  const extra = unknownKeys(body, KEYS);
  if (extra.length) return `Unknown field: ${extra.join(", ")}`;
  const out: TestAlertRequest = {};
  if (body.kind !== undefined) {
    if (body.kind !== "firing" && body.kind !== "resolved") return 'kind must be "firing" or "resolved"';
    out.kind = body.kind;
  }
  if (body.severity !== undefined) {
    if (body.severity !== "info" && body.severity !== "warning" && body.severity !== "critical") return 'severity must be "info", "warning" or "critical"';
    out.severity = body.severity;
  }
  if (body.source !== undefined) {
    if (body.source !== "ai") return 'source must be "ai"';
    out.source = "ai";
  }
  for (const key of ["ruleId", "target", "eventId"] as const) {
    const value = body[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || value === "" || value.length > 200) return `${key} must be a non-empty string`;
    out[key] = value;
  }
  return out;
}

export async function POST(request: Request) {
  const access = checkWriteAccess(request, "alerts-test");
  if (!access.ok) return access.response;
  const parsed = await parseBody(request);
  if (parsed === TOO_LARGE) return json({ error: `Body must be at most ${MAX_BODY_BYTES} bytes` }, 413);
  if (typeof parsed === "string") return bad(parsed);

  const engine = getAlertEngine();
  // Fresh configs so a rule edited a moment ago can be tested before the next cycle.
  const servicesConfig = await getServicesConfig().catch(() => null);
  const fresh = servicesConfig ? { services: servicesConfig, alerts: await getAlertsConfig() } : undefined;
  const result = await engine.test(parsed, fresh);
  if (!result.ok) {
    if (result.error === "rules-not-loaded") return json({ error: "Rules are still loading (the first check runs within 15 s); try again shortly" }, 503);
    return json({ error: result.message }, result.error === "store-unavailable" ? 503 : result.error === "event-not-found" ? 404 : 400);
  }
  const { results, eventId, kind, stored } = result;
  // A notifier that is not configured or switched off skips silently: say so, so "ok" is not misread as "sent".
  return json({ results, eventId, kind, stored, telegram: engine.telegram.status() });
}
