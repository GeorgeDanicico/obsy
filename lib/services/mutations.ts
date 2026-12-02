// Pure edits of a services config. Every function clones its input (configs from the store are deep-frozen)
// and returns the new config; nothing is validated or saved here. The caller runs `validateServicesConfig`
// (see store.ts). Failures that are about the request itself (unknown id, duplicate id) throw `MutationError`
// with path-style messages ready for the UI.

import { ID_PATTERN } from "../config/validate";
import type { Check, ContainerRole, Service, ServiceContainer, ServicesConfig } from "../config/types";

export class MutationError extends Error {
  constructor(readonly kind: "not_found" | "invalid", readonly errors: string[]) {
    super(errors.join("; "));
    this.name = "MutationError";
  }
}

const notFound = (message: string) => new MutationError("not_found", [message]);
const invalid = (message: string) => new MutationError("invalid", [message]);

/** An edit of some fields; `null` removes an optional field. */
export type Patch<T> = { [K in keyof T]?: T[K] | null };
export type ServicePatch = Patch<Omit<Service, "id">>;
/** A check without its id requirement (Omit would collapse the union). */
export type NewCheck = Check extends infer C ? (C extends Check ? Omit<C, "id"> & { id?: string } : never) : never;
export type CheckPatch = Record<string, unknown>;

const MAX_ID_LENGTH = 63;

/** "Expense Tracker!" -> "expense-tracker". Falls back to `fallback` when nothing usable is left. */
export function slugify(text: string, fallback = "item"): string {
  const slug = text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_ID_LENGTH)
    .replace(/-+$/g, "");
  return slug || fallback;
}

/** `base`, else `base-2`, `base-3`, … (trimmed so the id stays within 63 characters). */
export function uniqueId(base: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, MAX_ID_LENGTH - suffix.length).replace(/-+$/g, "")}${suffix}`;
    if (!used.has(candidate)) return candidate;
  }
}

const clone = (config: ServicesConfig): ServicesConfig => structuredClone(config);

function indexOfService(config: ServicesConfig, id: string): number {
  const index = config.services.findIndex((service) => service.id === id);
  if (index < 0) throw notFound(`services: no service with id ${JSON.stringify(id)}`);
  return index;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * JSON merge patch (RFC 7396): `null` removes a field, nested objects are merged the same way (so
 * `{ expect: { maxResponseMs: null } }` removes only that limit), arrays and other values replace.
 */
function applyPatch<T extends object>(target: T, patch: Record<string, unknown>): T {
  const next: Record<string, unknown> = { ...(target as Record<string, unknown>) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete next[key];
    else if (isPlainObject(value)) next[key] = applyPatch(isPlainObject(next[key]) ? next[key] : {}, value);
    else if (value !== undefined) next[key] = value;
  }
  return next as T;
}

function requireObject(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid(`${path}: must be an object`);
  return value as Record<string, unknown>;
}

function checkIdIsFree(id: string, taken: string[], path: string) {
  if (!ID_PATTERN.test(id)) throw invalid(`${path}.id: must be 1-63 lowercase letters, digits or dashes, starting with a letter or digit`);
  if (taken.includes(id)) throw invalid(`${path}.id: ${JSON.stringify(id)} is already used`);
}

// --- services ---

/** Adds a service at the end. The id is generated from the name (slug, deduped with -2, -3) when missing. */
export function addService(config: ServicesConfig, service: Omit<Service, "id"> & { id?: string }): ServicesConfig {
  const input = requireObject(service, "service") as Service;
  const next = clone(config);
  const ids = next.services.map((s) => s.id);
  const path = `services[${next.services.length}]`;
  let id: string;
  if (input.id === undefined || input.id === null || input.id === "") {
    if (typeof input.name !== "string" || input.name.trim() === "") throw invalid(`${path}.name: must be a non-empty string`);
    id = uniqueId(slugify(input.name, "service"), ids);
  } else {
    if (typeof input.id !== "string") throw invalid(`${path}.id: must be a string`);
    id = input.id;
    checkIdIsFree(id, ids, path);
  }
  next.services.push({ ...structuredClone(input), id });
  return next;
}

/** Edits a service in place. Renaming the id needs the explicit `newId` option and fails when it is taken. */
export function updateService(config: ServicesConfig, id: string, patch: ServicePatch & { id?: never }, options: { newId?: string } = {}): ServicesConfig {
  const next = clone(config);
  const index = indexOfService(next, id);
  const edits = requireObject(patch, `services[${index}]`);
  if ("id" in edits) throw invalid(`services[${index}].id: cannot be changed with the patch; pass newId to rename`);
  let updated = applyPatch(next.services[index], structuredClone(edits));
  if (options.newId !== undefined && options.newId !== id) {
    checkIdIsFree(options.newId, next.services.filter((_, i) => i !== index).map((s) => s.id), `services[${index}]`);
    updated = { ...updated, id: options.newId };
  }
  next.services[index] = updated;
  return next;
}

export function removeService(config: ServicesConfig, id: string): ServicesConfig {
  const next = clone(config);
  next.services.splice(indexOfService(next, id), 1);
  return next;
}

/** Sets the order. `ids` must list every service exactly once. */
export function reorderServices(config: ServicesConfig, ids: string[]): ServicesConfig {
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) throw invalid("ids: must be an array of service ids");
  const next = clone(config);
  const byId = new Map(next.services.map((service) => [service.id, service]));
  const errors: string[] = [];
  const seen = new Set<string>();
  ids.forEach((id, i) => {
    if (!byId.has(id)) errors.push(`ids[${i}]: no service with id ${JSON.stringify(id)}`);
    else if (seen.has(id)) errors.push(`ids[${i}]: ${JSON.stringify(id)} is listed twice`);
    seen.add(id);
  });
  for (const id of byId.keys()) if (!seen.has(id)) errors.push(`ids: missing service ${JSON.stringify(id)}`);
  if (errors.length > 0) throw new MutationError("invalid", errors);
  next.services = ids.map((id) => byId.get(id) as Service);
  return next;
}

// --- checks ---

function checkIndex(service: Service, serviceIndex: number, checkId: string): number {
  const index = (service.checks ?? []).findIndex((check) => check.id === checkId);
  if (index < 0) throw notFound(`services[${serviceIndex}].checks: no check with id ${JSON.stringify(checkId)}`);
  return index;
}

/** Adds a check. Its id defaults to the type (`http`, `tcp-5432`), deduped within the service. */
export function addCheck(config: ServicesConfig, serviceId: string, check: NewCheck): ServicesConfig {
  const next = clone(config);
  const serviceIndex = indexOfService(next, serviceId);
  const service = next.services[serviceIndex];
  const input = requireObject(check, "check") as Check;
  const checks = service.checks ?? [];
  const path = `services[${serviceIndex}].checks[${checks.length}]`;
  let id: string;
  if (input.id === undefined || input.id === null || input.id === "") {
    const base = input.type === "tcp" && Number.isInteger(input.port) ? `tcp-${input.port}` : slugify(String(input.type ?? "check"), "check");
    id = uniqueId(base, checks.map((c) => c.id));
  } else {
    if (typeof input.id !== "string") throw invalid(`${path}.id: must be a string`);
    id = input.id;
    checkIdIsFree(id, checks.map((c) => c.id), path);
  }
  service.checks = [...checks, { ...structuredClone(input), id } as Check];
  return next;
}

/**
 * Edits a check (`null` removes an optional field). When the patch changes `type`, it replaces the check
 * (keeping the id), because the fields of an http check do not belong on a tcp one.
 */
export function updateCheck(config: ServicesConfig, serviceId: string, checkId: string, patch: CheckPatch): ServicesConfig {
  const next = clone(config);
  const serviceIndex = indexOfService(next, serviceId);
  const service = next.services[serviceIndex];
  const index = checkIndex(service, serviceIndex, checkId);
  const checks = service.checks as Check[];
  const edits = requireObject(patch, `services[${serviceIndex}].checks[${index}]`);
  if ("id" in edits && edits.id !== checkId) throw invalid(`services[${serviceIndex}].checks[${index}].id: cannot be changed`);
  const { id: _id, ...rest } = structuredClone(edits);
  checks[index] = rest.type !== undefined && rest.type !== checks[index].type ? ({ ...applyPatch({}, rest), id: checkId } as Check) : applyPatch(checks[index], rest);
  return next;
}

export function removeCheck(config: ServicesConfig, serviceId: string, checkId: string): ServicesConfig {
  const next = clone(config);
  const serviceIndex = indexOfService(next, serviceId);
  const service = next.services[serviceIndex];
  const index = checkIndex(service, serviceIndex, checkId);
  (service.checks as Check[]).splice(index, 1);
  if (service.checks?.length === 0) delete service.checks;
  return next;
}

// --- containers ---

function containerIndex(service: Service, serviceIndex: number, name: string): number {
  const index = (service.containers ?? []).findIndex((container) => container.name === name);
  if (index < 0) throw notFound(`services[${serviceIndex}].containers: no container named ${JSON.stringify(name)}`);
  return index;
}

export function addContainer(config: ServicesConfig, serviceId: string, container: ServiceContainer): ServicesConfig {
  const next = clone(config);
  const serviceIndex = indexOfService(next, serviceId);
  const service = next.services[serviceIndex];
  const input = requireObject(container, "container") as ServiceContainer;
  const containers = service.containers ?? [];
  if (containers.some((c) => c.name === input.name)) throw invalid(`services[${serviceIndex}].containers[${containers.length}].name: ${JSON.stringify(input.name)} is already in this service`);
  service.containers = [...containers, structuredClone(input)];
  return next;
}

export function removeContainer(config: ServicesConfig, serviceId: string, name: string): ServicesConfig {
  const next = clone(config);
  const serviceIndex = indexOfService(next, serviceId);
  const service = next.services[serviceIndex];
  const index = containerIndex(service, serviceIndex, name);
  (service.containers as ServiceContainer[]).splice(index, 1);
  if (service.containers?.length === 0) delete service.containers;
  return next;
}

export function setContainerRole(config: ServicesConfig, serviceId: string, name: string, role: ContainerRole): ServicesConfig {
  const next = clone(config);
  const serviceIndex = indexOfService(next, serviceId);
  const service = next.services[serviceIndex];
  const index = containerIndex(service, serviceIndex, name);
  (service.containers as ServiceContainer[])[index].role = role;
  return next;
}
