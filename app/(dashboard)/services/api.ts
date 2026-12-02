// Client helpers for the services write API.

export type WriteResult<T> =
  | { kind: "ok"; body: T; version: string | null }
  | { kind: "conflict"; message: string }
  | { kind: "invalid"; errors: string[] }
  | { kind: "error"; message: string };

export const CONFLICT_MESSAGE = "services.json changed since you opened this page.";

/** A write with the guard header and, when given, `If-Match: <version>`. 409 / 422 / 403 are turned into results. */
export async function writeJson<T = Record<string, unknown>>(method: "POST" | "PUT" | "DELETE", url: string, body: unknown, version: string | null): Promise<WriteResult<T>> {
  try {
    const response = await fetch(url, {
      method,
      cache: "no-store",
      headers: { "x-obsy-action": "services-write", ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(version ? { "if-match": `"${version}"` } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = (await response.json().catch(() => ({}))) as T & { error?: string; errors?: string[]; version?: string; code?: string };
    // The file on disk is broken (a hand edit): reloading would not help, so say what is wrong.
    if (response.status === 409 && data.code === "invalid_file") return { kind: "error", message: data.error ?? "services.json on disk is invalid" };
    if (response.status === 409) return { kind: "conflict", message: CONFLICT_MESSAGE };
    if (response.status === 422) return { kind: "invalid", errors: data.errors ?? [data.error ?? "Invalid service"] };
    if (response.status === 403) return { kind: "error", message: data.error ?? "Only the owner's Tailscale login can change Obsy" };
    if (!response.ok) return { kind: "error", message: data.error ?? data.errors?.[0] ?? `Request failed (${response.status})` };
    return { kind: "ok", body: data, version: data.version ?? null };
  } catch {
    return { kind: "error", message: "Could not reach the server" };
  }
}

export async function validateService(service: unknown, replaceId: string | undefined, signal: AbortSignal): Promise<string[]> {
  const response = await fetch("/api/services/validate", { method: "POST", cache: "no-store", signal, headers: { "content-type": "application/json" }, body: JSON.stringify({ service, ...(replaceId ? { replaceId } : {}) }) });
  const body = (await response.json().catch(() => ({}))) as { errors?: string[]; error?: string };
  if (!response.ok) throw new Error(body.error ?? `Validation failed (${response.status})`);
  return body.errors ?? [];
}
