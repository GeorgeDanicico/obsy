import { NextResponse } from "next/server";
import type { EditFailure } from "@/lib/alerts/edit";

export const NO_STORE = { "Cache-Control": "no-store" };

export function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

export const fail = (status: number, error: string, errors?: string[]) => json({ error, ...(errors ? { errors } : {}) }, status);

export const isFailure = (value: unknown): value is EditFailure => typeof value === "object" && value !== null && "status" in value && "error" in value;

export const failure = (value: EditFailure) => fail(value.status, value.error, value.errors);

/** Reads a JSON object body; null when it is missing, malformed or not an object. */
export async function readObject(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await request.json();
    return typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Picks an optional string field: undefined when absent, null when the value has the wrong type. */
export function optionalString(body: Record<string, unknown>, key: string): string | undefined | null {
  const value = body[key];
  return value === undefined ? undefined : typeof value === "string" && value !== "" ? value : null;
}

export function unknownKeys(body: Record<string, unknown>, allowed: readonly string[]): string[] {
  return Object.keys(body).filter((key) => !allowed.includes(key));
}
