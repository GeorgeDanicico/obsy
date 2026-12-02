// Saving service edits: read the latest config, apply a mutation, validate, save. Serialized per process.
//
// Versioning decision: `version` is a SHA-256 content hash (first 16 hex chars) of the canonical JSON of the
// config being served. It is deterministic (the same content always has the same version, whatever the reload
// timing) and changes on hand edits as well as UI saves. `status().loadedAt` was rejected because it also changes
// whenever the file is merely re-read (for example after our own save or a touch with no content change), which
// would cause spurious 409s. Clients send the version they loaded as `If-Match` (or `baseVersion`); a mismatch
// is a 409 with the current config so the UI can offer a reload.

import { createHash } from "node:crypto";

import { getServicesConfig, getServicesConfigStatus, saveServicesConfig, validateServicesConfig } from "../config";
import type { ServicesConfig } from "../config/types";

export class VersionConflictError extends Error {
  constructor(readonly currentVersion: string, readonly expected: string) {
    super(`services.json changed since it was loaded (version ${currentVersion}, expected ${expected})`);
    this.name = "VersionConflictError";
  }
}

/**
 * services.json on disk does not parse or validate (a hand edit in progress). Obsy serves the last valid version,
 * whose version hash a client may well hold, so a save would silently replace the hand edit: refuse instead.
 */
export class ConfigFileInvalidError extends Error {
  constructor(readonly detail: string) {
    super(`services.json on disk is invalid (${detail}); fix or restore it before editing here`);
    this.name = "ConfigFileInvalidError";
  }
}

export function configVersion(config: ServicesConfig): string {
  return createHash("sha256").update(JSON.stringify(config)).digest("hex").slice(0, 16);
}

type Lock = { tail: Promise<unknown> };
const globalForLock = globalThis as typeof globalThis & { __obsyServicesLock?: Lock };

/** A per-process async mutex: callbacks run one at a time in call order, a failure does not block the next. */
export function withServicesLock<T>(fn: () => Promise<T>): Promise<T> {
  const lock = (globalForLock.__obsyServicesLock ??= { tail: Promise.resolve() });
  const run = lock.tail.then(fn, fn);
  lock.tail = run.catch(() => {});
  return run;
}

export type SaveOptions = { baseVersion?: string | null };

/**
 * Applies `mutate` to the latest config and saves it. Throws `VersionConflictError` (stale `baseVersion`),
 * `MutationError` (bad request) or `ConfigValidationError` (result invalid; nothing is written).
 * Returns the saved config, its version and what `mutate` returned besides the config (`select`).
 */
export function saveMutation(mutate: (config: ServicesConfig) => ServicesConfig, options: SaveOptions = {}): Promise<{ config: ServicesConfig; version: string }> {
  return withServicesLock(async () => {
    const current = await getServicesConfig();
    const fileError = getServicesConfigStatus().lastError;
    if (fileError) throw new ConfigFileInvalidError(fileError.message);
    const currentVersion = configVersion(current);
    if (options.baseVersion && options.baseVersion !== currentVersion) throw new VersionConflictError(currentVersion, options.baseVersion);
    const config = await saveServicesConfig(mutate(current));
    return { config, version: configVersion(config) };
  });
}

/** Dry run: applies the mutation and validates, without saving. Returns the problems (empty when valid). */
export async function dryRun(mutate: (config: ServicesConfig) => ServicesConfig): Promise<string[]> {
  try {
    const next = mutate(await getServicesConfig());
    const result = validateServicesConfig(structuredClone(next));
    return result.ok ? [] : result.errors;
  } catch (error) {
    const e = error as { name?: string; errors?: string[] };
    if ((e?.name === "MutationError" || e?.name === "ConfigValidationError") && e.errors) return e.errors;
    throw error;
  }
}
