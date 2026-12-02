// Hand-written validation for services.json v2. Messages are path-style so they can be shown as-is:
// `services[0].checks[1].url: must be an http(s) URL`.

import { parseJson } from "./json";
import {
  DEFAULT_CHECK_INTERVAL,
  DEFAULT_CHECK_TIMEOUT,
  MIN_CHECK_INTERVAL_MS,
  tryParseDuration,
  type ServicesConfig,
  type ValidationResult,
} from "./types";

export const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** Docker's container name rule (`[a-zA-Z0-9][a-zA-Z0-9_.-]+`). */
export const CONTAINER_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/;

const MAX_NAME_LENGTH = 100;
const MAX_TEXT_LENGTH = 2048;

type Errors = string[];
type Obj = Record<string, unknown>;

const isObject = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);
const isInt = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value);
const isPort = (value: unknown) => isInt(value) && value >= 1 && value <= 65535;

function rejectUnknownKeys(value: Obj, allowed: readonly string[], path: string, errors: Errors) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) errors.push(`${path}.${key}: unknown key (allowed: ${allowed.join(", ")})`);
  }
}

function expectObject(value: unknown, path: string, errors: Errors): value is Obj {
  if (isObject(value)) return true;
  errors.push(`${path}: must be an object`);
  return false;
}

function checkId(value: unknown, path: string, errors: Errors) {
  if (typeof value !== "string") errors.push(`${path}: must be a string`);
  else if (!ID_PATTERN.test(value)) errors.push(`${path}: must be 1-63 lowercase letters, digits or dashes, starting with a letter or digit`);
}

function checkText(value: unknown, path: string, errors: Errors, maxLength = MAX_NAME_LENGTH) {
  if (typeof value !== "string" || value.trim() === "") errors.push(`${path}: must be a non-empty string`);
  else if (value.length > maxLength) errors.push(`${path}: must be at most ${maxLength} characters`);
}

function checkBoolean(value: unknown, path: string, errors: Errors) {
  if (typeof value !== "boolean") errors.push(`${path}: must be true or false`);
}

function checkFlags(value: unknown, key: string, path: string, errors: Errors) {
  if (!expectObject(value, path, errors)) return;
  rejectUnknownKeys(value, [key], path, errors);
  if (value[key] !== undefined) checkBoolean(value[key], `${path}.${key}`, errors);
}

function isHttpUrl(value: string) {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.hostname !== "";
  } catch {
    return false;
  }
}

function checkDurations(check: Obj, path: string, errors: Errors) {
  let interval: number | undefined;
  let timeout: number | undefined;
  if (check.interval !== undefined) {
    interval = typeof check.interval === "string" ? tryParseDuration(check.interval) : undefined;
    if (interval === undefined) errors.push(`${path}.interval: must be a duration such as "60s", "5m" or "1h"`);
    else if (interval < MIN_CHECK_INTERVAL_MS) errors.push(`${path}.interval: must be at least 10s`);
  } else {
    interval = tryParseDuration(DEFAULT_CHECK_INTERVAL);
  }
  if (check.timeout !== undefined) {
    timeout = typeof check.timeout === "string" ? tryParseDuration(check.timeout) : undefined;
    if (timeout === undefined) errors.push(`${path}.timeout: must be a duration such as "5s" or "500ms"`);
  } else {
    timeout = tryParseDuration(DEFAULT_CHECK_TIMEOUT);
  }
  if (interval !== undefined && timeout !== undefined && interval >= MIN_CHECK_INTERVAL_MS && timeout >= interval) {
    errors.push(`${path}.timeout: must be shorter than the interval (${check.interval ?? DEFAULT_CHECK_INTERVAL})`);
  }
}

function checkHttpExpect(value: unknown, path: string, errors: Errors) {
  if (!expectObject(value, path, errors)) return;
  rejectUnknownKeys(value, ["status", "maxResponseMs", "bodyContains"], path, errors);
  if (value.status !== undefined) {
    const status = value.status;
    const valid = Array.isArray(status) && status.length === 2 && status.every((code) => isInt(code) && code >= 100 && code <= 599);
    if (!valid) errors.push(`${path}.status: must be a range of two status codes, e.g. [200, 299]`);
    else if ((status as number[])[0] > (status as number[])[1]) errors.push(`${path}.status: the first code must not be greater than the second`);
  }
  if (value.maxResponseMs !== undefined && !(isInt(value.maxResponseMs) && value.maxResponseMs > 0)) {
    errors.push(`${path}.maxResponseMs: must be a positive whole number of milliseconds`);
  }
  if (value.bodyContains !== undefined && value.bodyContains !== null) {
    if (typeof value.bodyContains !== "string" || value.bodyContains === "") errors.push(`${path}.bodyContains: must be a non-empty string or null`);
    else if (value.bodyContains.length > MAX_TEXT_LENGTH) errors.push(`${path}.bodyContains: must be at most ${MAX_TEXT_LENGTH} characters`);
  }
}

function checkCheck(check: unknown, path: string, errors: Errors) {
  if (!expectObject(check, path, errors)) return;
  checkId(check.id, `${path}.id`, errors);
  if (check.type === "http") {
    rejectUnknownKeys(check, ["id", "type", "interval", "timeout", "url", "method", "expect"], path, errors);
    if (typeof check.url !== "string" || !isHttpUrl(check.url)) errors.push(`${path}.url: must be an http(s) URL`);
    else if (check.url.length > MAX_TEXT_LENGTH) errors.push(`${path}.url: must be at most ${MAX_TEXT_LENGTH} characters`);
    if (check.method !== undefined && check.method !== "GET" && check.method !== "HEAD") errors.push(`${path}.method: must be "GET" or "HEAD"`);
    if (check.expect !== undefined) checkHttpExpect(check.expect, `${path}.expect`, errors);
  } else if (check.type === "tcp") {
    rejectUnknownKeys(check, ["id", "type", "interval", "timeout", "host", "port"], path, errors);
    if (typeof check.host !== "string" || !/^[A-Za-z0-9.:\-_[\]]{1,253}$/.test(check.host)) errors.push(`${path}.host: must be a host name or IP address`);
    if (!isPort(check.port)) errors.push(`${path}.port: must be a whole number from 1 to 65535`);
  } else {
    errors.push(`${path}.type: must be "http" or "tcp"`);
    return;
  }
  checkDurations(check, path, errors);
}

function checkService(service: unknown, path: string, errors: Errors, containerOwners: Map<string, string>) {
  if (!expectObject(service, path, errors)) return;
  rejectUnknownKeys(service, ["id", "name", "accent", "port", "containers", "checks", "logs", "alerts"], path, errors);
  checkId(service.id, `${path}.id`, errors);
  checkText(service.name, `${path}.name`, errors);
  if (service.accent !== undefined && !(typeof service.accent === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(service.accent))) {
    errors.push(`${path}.accent: must be a color name such as "violet"`);
  }
  if (service.port !== undefined && !isPort(service.port)) errors.push(`${path}.port: must be a whole number from 1 to 65535`);

  let containerCount = 0;
  if (service.containers !== undefined) {
    if (!Array.isArray(service.containers)) {
      errors.push(`${path}.containers: must be an array`);
    } else {
      containerCount = service.containers.length;
      service.containers.forEach((container, index) => {
        const containerPath = `${path}.containers[${index}]`;
        if (!expectObject(container, containerPath, errors)) return;
        rejectUnknownKeys(container, ["name", "role"], containerPath, errors);
        if (typeof container.name !== "string" || !CONTAINER_NAME_PATTERN.test(container.name)) {
          errors.push(`${containerPath}.name: must be a Docker container name (letters, digits, "_", "." or "-", at least 2 characters)`);
        } else {
          const owner = containerOwners.get(container.name);
          if (owner !== undefined) errors.push(`${containerPath}.name: "${container.name}" is already used by ${owner}`);
          else containerOwners.set(container.name, containerPath);
        }
        if (container.role !== "web" && container.role !== "worker" && container.role !== "other") {
          errors.push(`${containerPath}.role: must be "web", "worker" or "other"`);
        }
      });
    }
  }

  let checkCount = 0;
  if (service.checks !== undefined) {
    if (!Array.isArray(service.checks)) {
      errors.push(`${path}.checks: must be an array`);
    } else {
      checkCount = service.checks.length;
      const seen = new Map<string, number>();
      service.checks.forEach((check, index) => {
        const checkPath = `${path}.checks[${index}]`;
        checkCheck(check, checkPath, errors);
        if (isObject(check) && typeof check.id === "string") {
          const first = seen.get(check.id);
          if (first !== undefined) errors.push(`${checkPath}.id: "${check.id}" is already used by ${path}.checks[${first}]`);
          else seen.set(check.id, index);
        }
      });
    }
  }

  if (containerCount === 0 && checkCount === 0) errors.push(`${path}: needs at least one container or one check`);
  if (service.logs !== undefined) checkFlags(service.logs, "requestMetrics", `${path}.logs`, errors);
  if (service.alerts !== undefined) checkFlags(service.alerts, "mute", `${path}.alerts`, errors);
}

/** Validates a parsed services.json. The value is returned unchanged (defaults are not filled in). */
export function validateServicesConfig(input: unknown): ValidationResult<ServicesConfig> {
  const errors: Errors = [];
  if (!isObject(input)) return { ok: false, errors: ["(root): must be an object with \"version\" and \"services\""] };
  rejectUnknownKeys(input, ["version", "services"], "(root)", errors);
  if (input.version !== 2) errors.push(`version: must be 2`);
  if (!Array.isArray(input.services)) {
    errors.push(`services: must be an array`);
  } else {
    const ids = new Map<string, number>();
    const containerOwners = new Map<string, string>();
    input.services.forEach((service, index) => {
      const path = `services[${index}]`;
      checkService(service, path, errors, containerOwners);
      if (isObject(service) && typeof service.id === "string") {
        const first = ids.get(service.id);
        if (first !== undefined) errors.push(`${path}.id: "${service.id}" is already used by services[${first}]`);
        else ids.set(service.id, index);
      }
    });
  }
  // Unknown-key messages are written as "(root).key"; show them as plain "key".
  const cleaned = errors.map((message) => message.replace(/^\(root\)\./, ""));
  return cleaned.length ? { ok: false, errors: cleaned } : { ok: true, value: input as ServicesConfig };
}

/** Parses and validates services.json text; syntax errors are reported as "line L, column C: …". */
export function parseServicesConfig(text: string): ValidationResult<ServicesConfig> {
  const parsed = parseJson(text);
  if (!parsed.ok) return { ok: false, errors: [`line ${parsed.line}, column ${parsed.column}: ${parsed.error}`] };
  return validateServicesConfig(parsed.value);
}
