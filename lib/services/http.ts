// Shared plumbing for the /api/services route handlers.

import { NextResponse } from "next/server";

import { checkWriteAccess } from "../auth";
import type { ServicesConfig } from "../config/types";
import { saveMutation } from "./store";

export const WRITE_ACTION = "services-write";
const NO_STORE = { "Cache-Control": "no-store" };

export const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: NO_STORE });

/** The version the client loaded: `If-Match` header (quotes and W/ allowed), else `baseVersion` in the body or query. */
export function baseVersionOf(request: Request, body?: unknown): string | null {
  const header = request.headers.get("if-match")?.trim().replace(/^W\//, "").replace(/^"|"$/g, "");
  if (header && header !== "*") return header;
  const fromBody = body && typeof body === "object" ? (body as { baseVersion?: unknown }).baseVersion : undefined;
  if (typeof fromBody === "string" && fromBody) return fromBody;
  return new URL(request.url).searchParams.get("baseVersion") || null;
}

export async function readBody(request: Request): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; response: NextResponse }> {
  try {
    const body: unknown = await request.json();
    if (typeof body === "object" && body !== null && !Array.isArray(body)) return { ok: true, body: body as Record<string, unknown> };
    return { ok: false, response: json({ error: "Body must be a JSON object" }, 400) };
  } catch {
    return { ok: false, response: json({ error: "Body must be valid JSON" }, 400) };
  }
}

/**
 * Maps the errors a mutation can raise to the API's status codes. Matches on `name` rather than `instanceof`:
 * Next can bundle a module into several server chunks, which gives each chunk its own copy of the classes.
 */
export function errorResponse(error: unknown): NextResponse {
  const e = error as { name?: string; errors?: string[]; kind?: string; currentVersion?: string; message?: string };
  if (e?.name === "VersionConflictError") return json({ error: e.message, version: e.currentVersion }, 409);
  if (e?.name === "ConfigFileInvalidError") return json({ error: e.message, code: "invalid_file" }, 409);
  if (e?.name === "ConfigValidationError") return json({ errors: e.errors }, 422);
  if (e?.name === "MutationError") return e.kind === "not_found" ? json({ error: e.errors?.[0], errors: e.errors }, 404) : json({ errors: e.errors }, 422);
  console.error("[obsy] services API error:", error);
  return json({ error: "Internal error" }, 500);
}

type Handler = (body: Record<string, unknown>) => {
  mutate: (config: ServicesConfig) => ServicesConfig;
  pick: (saved: ServicesConfig) => Record<string, unknown>;
  /** Runs once the save succeeded (outside the services lock); its fields are added to the answer. */
  after?: (saved: ServicesConfig) => Promise<Record<string, unknown>>;
};

/**
 * A guarded write: checks access, reads the JSON body (when `withBody`), saves the mutation under the lock
 * and answers 200 `{ ...pick(saved), version }`.
 */
export async function guardedWrite(request: Request, build: Handler, options: { withBody?: boolean } = {}): Promise<NextResponse> {
  const access = checkWriteAccess(request, WRITE_ACTION);
  if (!access.ok) return access.response;
  let body: Record<string, unknown> = {};
  if (options.withBody !== false) {
    const read = await readBody(request);
    if (!read.ok) return read.response;
    body = read.body;
  }
  try {
    const { mutate, pick, after } = build(body);
    const saved = await saveMutation(mutate, { baseVersion: baseVersionOf(request, body) });
    const extra = after ? await after(saved.config) : {};
    return json({ ...pick(saved.config), ...extra, version: saved.version });
  } catch (error) {
    return errorResponse(error);
  }
}
