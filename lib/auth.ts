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
