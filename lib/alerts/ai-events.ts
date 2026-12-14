// AI-raised alert events: `POST /api/alerts/events` (Bearer OBSY_AI_TOKEN) and `GET /api/alerts/events` (read access).
// An AI event is an ordinary `alert_events` row (source "ai", rule "ai") that goes through the normal notification
// queue, so Telegram (🤖 prefix), the webhook and the history show it like any other alert.
// The AI token can do nothing else: no config writes, no restarts.

import { randomBytes } from "node:crypto";
import path from "node:path";

import { NextResponse } from "next/server";

import { bearerMatches, checkReadAccess } from "../auth";
import { configDir } from "../config/dir";
import { getServicesConfig } from "../config/services";
import type { ServicesConfig } from "../config/types";
import { getStore } from "../store/store";
import type { Store } from "../store/types";
import { splitAiMessage } from "./integrations";
import { HOST_TARGET } from "./rules";
import { SEVERITIES, type AlertNotification, type NotificationKind, type Severity } from "./types";

export const AI_RULE_ID = "ai";
export const AI_SOURCE = "ai";
export const AI_RATE_LIMIT = 10;
export const AI_RATE_WINDOW_MS = 3_600_000;
export const MAX_TITLE = 120;
export const MAX_MESSAGE = 2000;
export const MAX_DEDUPE_KEY = 64;
export const MAX_BODY_BYTES = 16_384;
const DEDUPE_KEY = /^[A-Za-z0-9._-]+$/;
// Control characters (C0, DEL, C1) and bidi overrides/isolates, which could garble or visually rewrite the
// Telegram message and the UI. The message may still use newlines and tabs.
const BAD_TITLE_CHARS = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
const BAD_MESSAGE_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
const NO_STORE = { "Cache-Control": "no-store" };

export type AiEventDeps = {
  store: () => Pick<Store, "insertAlertEvent" | "resolveAlertEvent" | "listAlertEvents">;
  push: (notification: AlertNotification) => void;
  services: () => Promise<ServicesConfig>;
  now?: () => number;
  env?: Record<string, string | undefined>;
};

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => NextResponse.json(body, { status, headers: { ...NO_STORE, ...headers } });

/** The body as text, or null when it is longer than `max` bytes (stops reading there). */
export async function readCapped(request: Request, max: number): Promise<string | null> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}


export async function handleAiEventPost(request: Request, deps: AiEventDeps): Promise<NextResponse> {
  const env = deps.env ?? process.env;
  const now = (deps.now ?? Date.now)();

  if (!env.OBSY_AI_TOKEN?.trim() || !bearerMatches(request, env.OBSY_AI_TOKEN)) {
    return json({ error: "A valid Authorization: Bearer <OBSY_AI_TOKEN> header is required" }, 401, { "WWW-Authenticate": "Bearer" });
  }

  const text = await readCapped(request, MAX_BODY_BYTES);
  if (text === null) return json({ error: `Body must be at most ${MAX_BODY_BYTES} bytes` }, 413);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return json({ error: "Body must be valid JSON" }, 400);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return json({ error: "Body must be a JSON object" }, 400);
  const body = raw as Record<string, unknown>;

  const errors: string[] = [];
  const resolveRequested = body.resolve === true;
  if (body.resolve !== undefined && typeof body.resolve !== "boolean") errors.push("resolve: must be true or false");

  let dedupeKey: string | undefined;
  if (body.dedupeKey !== undefined) {
    if (typeof body.dedupeKey !== "string" || body.dedupeKey.length < 1 || body.dedupeKey.length > MAX_DEDUPE_KEY || !DEDUPE_KEY.test(body.dedupeKey)) {
      errors.push(`dedupeKey: must be 1-${MAX_DEDUPE_KEY} characters of letters, digits, ".", "_" or "-"`);
    } else dedupeKey = body.dedupeKey;
  }
  if (resolveRequested && dedupeKey === undefined && !errors.length) errors.push("resolve: needs a dedupeKey");

  let severity: Severity = "warning";
  let title = "";
  let message = "";
  if (!resolveRequested || body.severity !== undefined) {
    if (!SEVERITIES.includes(body.severity as Severity)) errors.push('severity: must be "info", "warning" or "critical"');
    else severity = body.severity as Severity;
  }
  if (!resolveRequested || body.title !== undefined) {
    if (typeof body.title !== "string" || body.title.trim() === "" || body.title.length > MAX_TITLE || BAD_TITLE_CHARS.test(body.title)) errors.push(`title: must be 1-${MAX_TITLE} characters on one line, without control characters`);
    else title = body.title.trim();
  }
  if (!resolveRequested || body.message !== undefined) {
    if (typeof body.message !== "string" || body.message.trim() === "" || body.message.length > MAX_MESSAGE || BAD_MESSAGE_CHARS.test(body.message)) errors.push(`message: must be 1-${MAX_MESSAGE} characters, without control characters other than newline and tab`);
    else message = body.message.trim();
  }
  if (body.serviceId !== undefined && typeof body.serviceId !== "string") errors.push("serviceId: must be a string");
  if (errors.length) return json({ errors }, 422);

  let serviceName: string | undefined;
  const serviceId = typeof body.serviceId === "string" ? body.serviceId : undefined;
  if (serviceId !== undefined) {
    const service = (await deps.services()).services.find((s) => s.id === serviceId);
    if (!service) return json({ errors: [`serviceId: unknown service "${serviceId}"`] }, 422);
    serviceName = service.name;
  }

  const target = (serviceId ?? HOST_TARGET) + (dedupeKey ? `:ai:${dedupeKey}` : "");
  const store = deps.store();
  const open = store.listAlertEvents({ source: AI_SOURCE, state: "firing", test: false, limit: 1000 });

  if (resolveRequested) {
    const suffix = `:ai:${dedupeKey}`;
    // Exact target first (the service given, or the host). Without a serviceId, a service event with this key is
    // found too, but only when it is the only one, so the call never resolves an event the caller did not mean.
    let event = open.find((e) => e.target === target);
    if (!event && serviceId === undefined) {
      const matches = open.filter((e) => e.target.endsWith(suffix));
      if (matches.length > 1) return json({ error: "Several services have an open AI event with this dedupeKey; give the serviceId" }, 409);
      event = matches[0];
    }
    if (!event) return json({ error: "No open AI event with this dedupeKey" }, 404);
    store.resolveAlertEvent(event.id, now);
    const stored = splitAiMessage(event.message);
    const eventService = event.target.split(":")[0];
    const svc = eventService === HOST_TARGET ? undefined : (await deps.services()).services.find((s) => s.id === eventService);
    deps.push(notification("resolved", { event, title: stored.title, message: stored.message || stored.title, svcId: svc?.id, svcName: svc?.name, now }));
    return json({ id: event.id, state: "resolved", target: event.target });
  }

  if (dedupeKey !== undefined) {
    const existing = open.find((e) => e.target === target);
    if (existing) return json({ id: existing.id, state: "firing", target, deduplicated: true });
  }

  const recent = store.listAlertEvents({ source: AI_SOURCE, test: false, limit: 1000 }).filter((e) => e.startedAt > now - AI_RATE_WINDOW_MS);
  if (recent.length >= AI_RATE_LIMIT) {
    const oldest = Math.min(...recent.map((e) => e.startedAt));
    const retryAfter = Math.max(1, Math.ceil((oldest + AI_RATE_WINDOW_MS - now) / 1000));
    return json({ error: `At most ${AI_RATE_LIMIT} AI events per hour` }, 429, { "Retry-After": String(retryAfter) });
  }

  const event = {
    id: `ai-${randomBytes(8).toString("hex")}`,
    ruleId: AI_RULE_ID,
    target,
    severity,
    state: "firing",
    value: null,
    threshold: null,
    message: `${title}\n${message}`,
    source: AI_SOURCE,
    startedAt: now,
    resolvedAt: null,
  };
  store.insertAlertEvent(event);
  deps.push(notification("firing", { event, title, message, svcId: serviceId, svcName: serviceName, now }));
  return json({ id: event.id, state: "firing", target }, 201);
}

function notification(
  kind: NotificationKind,
  o: { event: { id: string; target: string; severity: string; startedAt: number }; title: string; message: string; svcId?: string; svcName?: string; now: number },
): AlertNotification {
  return {
    kind,
    severity: o.event.severity as Severity,
    ruleId: AI_RULE_ID,
    ruleName: o.title,
    target: o.event.target,
    targetLabel: o.svcName ?? "Host",
    ...(o.svcId !== undefined ? { serviceId: o.svcId, serviceName: o.svcName } : {}),
    metric: "ai",
    value: null,
    threshold: 0,
    comparison: "above",
    unit: "",
    message: kind === "resolved" ? `Resolved: ${o.title}` : o.message,
    startedAt: o.event.startedAt,
    at: o.now,
    durationMs: Math.max(0, o.now - o.event.startedAt),
    eventId: o.event.id,
    source: "ai",
    link: o.svcId ? `/services/${o.svcId}` : "/host",
  };
}

export function handleAlertEventsGet(request: Request, deps: Pick<AiEventDeps, "store" | "env">): NextResponse {
  const access = checkReadAccess(request, deps.env ?? process.env);
  if (!access.ok) return access.response;
  const params = new URL(request.url).searchParams;

  const limitRaw = params.get("limit");
  let limit = 50;
  if (limitRaw !== null) {
    if (!/^\d{1,4}$/.test(limitRaw) || Number(limitRaw) < 1) return json({ error: "limit must be a whole number from 1 to 200" }, 400);
    limit = Math.min(Number(limitRaw), 200);
  }
  const state = params.get("state");
  if (state !== null && state !== "firing" && state !== "resolved") return json({ error: 'state must be "firing" or "resolved"' }, 400);
  const service = params.get("service");
  if (service !== null && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(service)) return json({ error: "service is not a valid id" }, 400);
  const source = params.get("source");
  if (source !== null && !/^[a-z0-9_-]{1,32}$/.test(source)) return json({ error: "source is not valid" }, 400);
  const testParam = params.get("test") ?? "include";
  if (testParam !== "include" && testParam !== "exclude" && testParam !== "only") return json({ error: 'test must be "include", "exclude" or "only"' }, 400);

  try {
    const events = deps.store().listAlertEvents({ limit, ...(state ? { state } : {}), ...(service ? { serviceId: service } : {}), ...(source ? { source } : {}), ...(testParam === "exclude" ? { test: false } : testParam === "only" ? { test: true } : {}) });
    return json({ events });
  } catch {
    return json({ error: "Alert events are temporarily unavailable" }, 503);
  }
}

export async function defaultAiEventDeps(): Promise<AiEventDeps> {
  const { getAlertEngine } = await import("./runtime");
  return {
    store: () => getStore(path.join(configDir(), "obsy.db")),
    push: (n) => getAlertEngine().queue.push(n),
    services: getServicesConfig,
  };
}
