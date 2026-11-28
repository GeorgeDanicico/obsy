import { createHash, timingSafeEqual } from "node:crypto";

import { NextResponse } from "next/server";

/**
 * Guard for every endpoint that changes something (restart, config writes, mutes, test sends).
 *
 * 1. The request must carry `x-obsy-action: <action>`. A custom header forces a CORS preflight,
 *    so another website cannot trigger the action with a plain cross-origin form POST.
 * 2. When `OBSY_OWNER_LOGIN` is set (e.g. "you@github"), the request must come through
 *    `tailscale serve`, which adds the `Tailscale-User-Login` header for the tailnet user, and
 *    that login must match. Obsy itself only listens on 127.0.0.1, so the header can only be
 *    set by tailscale serve or by a process on the VPS itself.
 */
export type WriteGuardResult = { ok: true; login: string | null } | { ok: false; response: NextResponse };

export const ACTION_HEADER = "x-obsy-action";
export const TAILSCALE_LOGIN_HEADER = "tailscale-user-login";

export function ownerLogin(env: Record<string, string | undefined> = process.env): string | null {
  const value = env.OBSY_OWNER_LOGIN?.trim();
  return value ? value.toLowerCase() : null;
}

export function checkWriteAccess(request: Request, action: string, env: Record<string, string | undefined> = process.env): WriteGuardResult {
  // A bearer token (OBSY_API_TOKEN / OBSY_AI_TOKEN) never authorizes a change through this guard.
  if (request.headers.has("authorization")) {
    return { ok: false, response: NextResponse.json({ error: "API tokens are read-only" }, { status: 403 }) };
  }
  if (request.headers.get(ACTION_HEADER) !== action) {
    return { ok: false, response: NextResponse.json({ error: `Missing ${ACTION_HEADER}: ${action} header` }, { status: 400 }) };
  }

  const login = request.headers.get(TAILSCALE_LOGIN_HEADER)?.trim().toLowerCase() || null;
  const owner = ownerLogin(env);
  if (owner && login !== owner) {
    return { ok: false, response: NextResponse.json({ error: "Only the owner's Tailscale login can change Obsy" }, { status: 403 }) };
  }
  return { ok: true, login };
}

/** For the Settings page: whether write actions are restricted, without revealing the login. */
export function writeAccessStatus(env: Record<string, string | undefined> = process.env) {
  return { ownerRestricted: ownerLogin(env) !== null };
}

function safeEqual(a: string, b: string): boolean {
  // Hash first so the comparison is constant-time regardless of length.
  return timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
}

/** The token of an `Authorization: Bearer <token>` header, or null. */
export function bearerToken(request: Request): string | null {
  const match = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization")?.trim() ?? "");
  return match ? match[1] : null;
}

/** True when the request's bearer token equals `expected` (constant-time); false when either is missing. */
export function bearerMatches(request: Request, expected: string | undefined): boolean {
  const token = bearerToken(request);
  const wanted = expected?.trim();
  return token !== null && !!wanted && safeEqual(token, wanted);
}

/**
 * Guard for the GET read endpoints. Without an `Authorization` header the request is a browser over Tailscale and
 * passes, as before. With one, it must be `Bearer <OBSY_API_TOKEN>` (else 401, also when OBSY_API_TOKEN is not set),
 * so a wrong token, or the OBSY_AI_TOKEN, never reads anything.
 */
export function checkReadAccess(request: Request, env: Record<string, string | undefined> = process.env): { ok: true } | { ok: false; response: NextResponse } {
  if (!request.headers.has("authorization")) return { ok: true };
  if (bearerMatches(request, env.OBSY_API_TOKEN)) return { ok: true };
  return { ok: false, response: NextResponse.json({ error: "Invalid API token" }, { status: 401, headers: { "WWW-Authenticate": "Bearer" } }) };
}

/**
 * Guard for GET endpoints that are for the browser only (settings, service config, container discovery): any
 * `Authorization` header is refused, so neither API token reads them.
 */
export function rejectBearer(request: Request): { ok: true } | { ok: false; response: NextResponse } {
  if (request.headers.has("authorization")) return { ok: false, response: NextResponse.json({ error: "This endpoint is not available to API tokens" }, { status: 403 }) };
  return { ok: true };
}

/*
 * Every GET route under app/api and its guard:
 *
 *   checkReadAccess (browser, or Bearer OBSY_API_TOKEN):
 *     /api/status  /api/metrics  /api/history  /api/logs  /api/logs/metrics  /api/logs/stream
 *     /api/alerts  /api/alerts/events (GET)
 *   rejectBearer (browser only; 403 when an Authorization header is present):
 *     /api/settings  /api/services  /api/services/discover
 *
 * Every POST/PUT/DELETE uses checkWriteAccess (which also refuses bearer tokens), except
 * POST /api/alerts/events (Bearer OBSY_AI_TOKEN only) and POST /api/services/validate (a dry run that writes
 * nothing; rejectBearer). app/api/route-access.test.ts asserts this for every route module.
 */
