// Pure state logic of the service form: service <-> form values, error paths -> fields. No React here.

import type { Check, ContainerRole, Service } from "@/lib/config/types";
import { slugify, uniqueId } from "@/lib/services/mutations";

export { slugify, uniqueId };

export const ACCENTS = ["violet", "orange", "blue", "green"] as const;
export const ROLES: ContainerRole[] = ["web", "worker", "other"];

export type CheckForm = {
  /** Client-only React key. */
  key: string;
  /** Existing id of a saved check (kept on edit); empty for a new one (generated on save). */
  id: string;
  type: "http" | "tcp";
  interval: string;
  timeout: string;
  url: string;
  method: "GET" | "HEAD";
  statusMin: string;
  statusMax: string;
  maxResponseMs: string;
  bodyContains: string;
  host: string;
  port: string;
};

export type ContainerForm = { name: string; role: ContainerRole };

export type FormValues = {
  id: string;
  /** True once the user typed in the id field: the id then stops following the name. */
  idEdited: boolean;
  name: string;
  accent: string;
  port: string;
  containers: ContainerForm[];
  checks: CheckForm[];
  requestMetrics: boolean;
  /** Passed through untouched (the form has no UI for it). */
  alerts?: Service["alerts"];
};

let keyCounter = 0;
const nextKey = () => `c${(keyCounter += 1)}`;

export function newCheck(type: "http" | "tcp", defaults: Partial<CheckForm> = {}): CheckForm {
  return { key: nextKey(), id: "", type, interval: "", timeout: "", url: "", method: "GET", statusMin: "", statusMax: "", maxResponseMs: "", bodyContains: "", host: "", port: "", ...defaults };
}

export function emptyForm(): FormValues {
  return { id: "", idEdited: false, name: "", accent: "", port: "", containers: [], checks: [], requestMetrics: true };
}

const text = (value: number | string | undefined | null) => (value === undefined || value === null ? "" : String(value));

function checkToForm(check: Check): CheckForm {
  const base = { id: check.id, interval: text(check.interval), timeout: text(check.timeout) };
  if (check.type === "tcp") return newCheck("tcp", { ...base, host: check.host, port: text(check.port) });
  return newCheck("http", {
    ...base,
    url: check.url,
    method: check.method ?? "GET",
    statusMin: text(check.expect?.status?.[0]),
    statusMax: text(check.expect?.status?.[1]),
    maxResponseMs: text(check.expect?.maxResponseMs),
    bodyContains: text(check.expect?.bodyContains),
  });
}

/** Form values for an existing service (or a discovery suggestion). */
export function fromService(service: Service, options: { idEdited?: boolean } = {}): FormValues {
  return {
    id: service.id,
    idEdited: options.idEdited ?? true,
    name: service.name,
    accent: service.accent ?? "",
    port: text(service.port),
    containers: (service.containers ?? []).map((c) => ({ name: c.name, role: c.role })),
    checks: (service.checks ?? []).map(checkToForm),
    requestMetrics: service.logs?.requestMetrics !== false,
    ...(service.alerts ? { alerts: structuredClone(service.alerts) } : {}),
  };
}

/** The id that follows the name until the user edits it. */
export function autoId(name: string, taken: string[]): string {
  return name.trim() ? uniqueId(slugify(name, "service"), taken) : "";
}

/** `base`, `base-2`, ... avoiding the ids already in use. */
function checkIdFor(check: CheckForm, used: Set<string>): string {
  if (check.id) return check.id;
  const port = Number(check.port);
  const base = check.type === "tcp" && Number.isInteger(port) && port > 0 ? `tcp-${port}` : check.type;
  return uniqueId(base, used);
}

/** Number from a text field; empty means "not set" (undefined), unparseable text becomes NaN (JSON null) so the server reports it. */
function num(value: string): number | undefined {
  const trimmed = value.trim();
  return trimmed === "" ? undefined : Number(trimmed);
}

const put = <T extends object>(target: T, key: string, value: unknown) => {
  if (value !== undefined && value !== "") (target as Record<string, unknown>)[key] = value;
};

function checkFromForm(form: CheckForm, id: string): Check {
  const out: Record<string, unknown> = { id, type: form.type };
  put(out, "interval", form.interval.trim());
  put(out, "timeout", form.timeout.trim());
  if (form.type === "tcp") {
    out.host = form.host.trim();
    out.port = num(form.port) ?? null;
    return out as Check;
  }
  out.url = form.url.trim();
  if (form.method !== "GET") out.method = form.method;
  const expect: Record<string, unknown> = {};
  if (form.statusMin.trim() !== "" || form.statusMax.trim() !== "") expect.status = [num(form.statusMin) ?? NaN, num(form.statusMax) ?? NaN];
  put(expect, "maxResponseMs", num(form.maxResponseMs));
  put(expect, "bodyContains", form.bodyContains);
  if (Object.keys(expect).length > 0) out.expect = expect;
  return out as Check;
}

/** Form values -> the service JSON sent to the API. Empty fields are left out. */
export function toService(values: FormValues): Service {
  const service: Service = { id: values.id.trim(), name: values.name.trim() };
  if (values.accent) service.accent = values.accent;
  const port = num(values.port);
  if (port !== undefined) service.port = port;
  if (values.containers.length > 0) service.containers = values.containers.map((c) => ({ name: c.name.trim(), role: c.role }));
  if (values.checks.length > 0) {
    const used = new Set(values.checks.map((c) => c.id).filter(Boolean));
    service.checks = values.checks.map((c) => {
      const id = checkIdFor(c, used);
      used.add(id);
      return checkFromForm(c, id);
    });
  }
  if (!values.requestMetrics) service.logs = { requestMetrics: false };
  if (values.alerts) service.alerts = structuredClone(values.alerts);
  return service;
}

/** A `PUT /api/services/[id]` patch that turns `existing` into `next`: fields `next` lacks are sent as null. */
export function buildPatch(existing: Service, next: Service): Record<string, unknown> {
  const { id: _existingId, ...rest } = existing;
  const { id: _nextId, ...fields } = next;
  const patch: Record<string, unknown> = Object.fromEntries(Object.keys(rest).map((key) => [key, null]));
  return { ...patch, ...fields };
}

export type FieldErrors = { fields: Record<string, string[]>; general: string[] };

/**
 * Maps validation messages (`services[2].checks[0].expect.status: must be ...`) to form field keys
 * (`checks.0.expect.status`). Messages without a field (`services[2]: needs at least one ...`) are general.
 */
export function mapErrors(errors: string[]): FieldErrors {
  const result: FieldErrors = { fields: {}, general: [] };
  for (const error of errors) {
    const match = /^services\[\d+\]\.([^:]+): (.*)$/.exec(error);
    if (!match) {
      result.general.push(error.replace(/^services\[\d+\]: /, ""));
      continue;
    }
    const key = match[1].replace(/\[(\d+)\]/g, ".$1");
    (result.fields[key] ??= []).push(match[2]);
  }
  return result;
}

/** Messages of one field, plus those of its children (`checks.0` includes `checks.0.url`) when `deep`. */
export function errorsFor(errors: FieldErrors, key: string): string[] {
  return errors.fields[key] ?? [];
}

/** Container suggestions: names not yet in the form. */
export function availableContainers(known: string[], values: FormValues): string[] {
  const taken = new Set(values.containers.map((c) => c.name));
  return [...new Set(known)].filter((name) => !taken.has(name));
}

/** Applies a rename: keeps the id in step with the name until the user edited it (create only). */
export function withName(values: FormValues, name: string, takenIds: string[], lockedId: boolean): FormValues {
  if (lockedId || values.idEdited) return { ...values, name };
  return { ...values, name, id: autoId(name, takenIds) };
}
