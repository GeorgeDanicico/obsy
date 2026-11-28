// One-time v1 → v2 migration: /etc/obsy/apps.json (a flat list of containers) → services.json.

import { execFile } from "node:child_process";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { inspectNetworkContext, reachPort, urlFor, type NetworkContext } from "../docker-network";
import { backupsDir } from "./dir";
import { writeFileAtomic } from "./file-store";
import { parseJson } from "./json";
import type { Check, ContainerRole, Service, ServicesConfig } from "./types";
import { CONTAINER_NAME_PATTERN, ID_PATTERN, validateServicesConfig } from "./validate";

/** An entry of the v1 apps.json (a flat list of containers, before services). */
export type V1App = {
  id: string;
  name: string;
  container: string;
  port?: number;
  healthUrl?: string;
  accent?: string;
};

export type MigrationReport = {
  /** Ids of the services written to services.json. */
  migrated: string[];
  /** v1 ids folded into another service as a worker container. */
  merged: string[];
  /** v1 ids left out: the container does not exist, or the entry was unusable. */
  dropped: string[];
  /** Things worth knowing that did not stop an entry from migrating (e.g. an id was renamed). */
  warnings: string[];
};

export type MigrateOptions = {
  /** true: exists; false: definitely missing (dropped); undefined: unknown (kept). */
  containerExists?: (name: string) => boolean | undefined;
  /**
   * Obsy's own networks and the inspected containers: a health URL on the host (host.docker.internal, localhost)
   * is rewritten to the address Obsy can actually reach. Missing (Docker unknown): URLs are kept as they are.
   */
  network?: NetworkContext | null;
};

type Entry = {
  v1Id: string;
  id: string;
  name: string;
  container: string;
  port?: number;
  healthUrl?: string;
  accent?: string;
};

const WORKER_SUFFIX = "-worker";
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63)
    .replace(/-+$/, "");
}

function isHttpUrl(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

const HOST_LOCAL = new Set(["host.docker.internal", "localhost", "127.0.0.1", "[::1]"]);
export const UNREACHABLE_HEALTH_WARNING = "health URL not reachable from Obsy's network; relying on Docker state/healthcheck";

/**
 * A v1 health URL pointed at a port published on the host, which a container cannot reach when the port is bound to
 * 127.0.0.1. Rewrites it to what Obsy can reach (keeping path and query): `{ url }`, or `{ url: undefined }` when
 * nothing reaches it. Unchanged when the URL is not on the host, the port is not the container's, or Docker is unknown.
 */
export function reachableHealthUrl(raw: string, container: string, network: NetworkContext | null | undefined): { url?: string; note?: string } {
  const url = new URL(raw);
  if (!HOST_LOCAL.has(url.hostname.toLowerCase()) || !network || network.self.kind === "unknown") return { url: raw };
  const target = network.containers.get(container);
  if (!target) return { url: raw };
  const hostPort = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  const mapped = target.ports.find((p) => p.bindings.some((b) => b.hostPort === hostPort));
  if (!mapped) return { url: raw };
  const reach = reachPort(network.self, target, mapped.container, hostPort);
  if (reach.kind === "unknown") return { url: raw };
  if (reach.kind === "unreachable") return { note: `${UNREACHABLE_HEALTH_WARNING} (${raw}: ${reach.reason})` };
  const next = urlFor(reach, url);
  if (next === url.toString()) return { url: raw };
  return { url: next, note: `healthUrl ${raw} rewritten to ${next} (${reach.kind === "network" ? `shared Docker network ${reach.network}` : reach.kind === "loopback" ? "Obsy runs on the host" : "published on the host"})` };
}

const isWorkerish = (entry: Entry) => entry.id.includes("worker") || entry.container.includes("worker");

/** The entry `worker` belongs to, if any: `<parentId>-worker`, or a container `<prefix>-worker` next to `<prefix>` / `<prefix>-*`. */
function findParent(worker: Entry, entries: Entry[]): Entry | undefined {
  const candidates = entries.filter((entry) => entry !== worker && !isWorkerish(entry));
  if (worker.id.endsWith(WORKER_SUFFIX)) {
    const parentId = worker.id.slice(0, -WORKER_SUFFIX.length);
    const byId = candidates.find((entry) => entry.id === parentId);
    if (byId) return byId;
  }
  if (worker.container.endsWith(WORKER_SUFFIX)) {
    const prefix = worker.container.slice(0, -WORKER_SUFFIX.length);
    if (prefix) return candidates.find((entry) => entry.container === prefix || entry.container.startsWith(`${prefix}-`));
  }
  return undefined;
}

function uniqueId(base: string, taken: Set<string>): string {
  let id = base;
  for (let n = 2; taken.has(id); n += 1) id = `${base.slice(0, 63 - String(n).length - 1)}-${n}`;
  taken.add(id);
  return id;
}

function uniqueCheckId(base: string, checks: Check[]): string {
  let id = base;
  for (let n = 2; checks.some((check) => check.id === id); n += 1) id = `${base}-${n}`;
  return id;
}

/** Converts v1 apps to a v2 services config. Pure: Docker is consulted only through `containerExists`. */
export function migrateV1(apps: unknown, options: MigrateOptions = {}): { config: ServicesConfig; report: MigrationReport } {
  const report: MigrationReport = { migrated: [], merged: [], dropped: [], warnings: [] };
  const list = Array.isArray(apps) ? apps : [];
  const takenIds = new Set<string>();
  const seenContainers = new Set<string>();
  const entries: Entry[] = [];

  list.forEach((raw, index) => {
    const label = isObject(raw) && typeof raw.id === "string" && raw.id ? raw.id : `#${index}`;
    if (!isObject(raw) || typeof raw.container !== "string" || !CONTAINER_NAME_PATTERN.test(raw.container)) {
      report.dropped.push(label);
      report.warnings.push(`${label}: no valid "container"; skipped`);
      return;
    }
    const container = raw.container;
    if (seenContainers.has(container)) {
      report.dropped.push(label);
      report.warnings.push(`${label}: container "${container}" is already listed; skipped`);
      return;
    }
    if (options.containerExists?.(container) === false) {
      report.dropped.push(label);
      return;
    }
    seenContainers.add(container);

    const rawId = typeof raw.id === "string" ? raw.id : "";
    const base = ID_PATTERN.test(rawId) ? rawId : slugify(rawId) || slugify(container) || "service";
    const id = uniqueId(base, takenIds);
    if (id !== rawId) report.warnings.push(`${label}: id renamed to "${id}"`);
    const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, 100) : id;
    const port = typeof raw.port === "number" && Number.isInteger(raw.port) && raw.port >= 1 && raw.port <= 65535 ? raw.port : undefined;
    const accent = typeof raw.accent === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(raw.accent) ? raw.accent : undefined;
    let healthUrl: string | undefined;
    if (typeof raw.healthUrl === "string" && raw.healthUrl) {
      if (isHttpUrl(raw.healthUrl)) {
        const reachable = reachableHealthUrl(raw.healthUrl, container, options.network);
        healthUrl = reachable.url;
        if (reachable.note) report.warnings.push(`${label}: ${reachable.note}`);
      } else report.warnings.push(`${label}: healthUrl is not an http(s) URL; no check added`);
    }
    entries.push({ v1Id: label, id, name, container, port, healthUrl, accent });
  });

  const parentOf = new Map<Entry, Entry>();
  for (const entry of entries) {
    if (!isWorkerish(entry)) continue;
    const parent = findParent(entry, entries);
    if (parent) parentOf.set(entry, parent);
  }

  const services: Service[] = [];
  const serviceOf = new Map<Entry, Service>();
  for (const entry of entries) {
    if (parentOf.has(entry)) continue;
    const role: ContainerRole = isWorkerish(entry) ? "worker" : "web";
    const checks: Check[] = entry.healthUrl ? [{ id: "health", type: "http", url: entry.healthUrl }] : [];
    const service: Service = {
      id: entry.id,
      name: entry.name,
      ...(entry.accent ? { accent: entry.accent } : {}),
      ...(entry.port !== undefined ? { port: entry.port } : {}),
      containers: [{ name: entry.container, role }],
      ...(checks.length ? { checks } : {}),
    };
    services.push(service);
    serviceOf.set(entry, service);
    report.migrated.push(service.id);
  }

  for (const [worker, parent] of parentOf) {
    const service = serviceOf.get(parent)!;
    service.containers!.push({ name: worker.container, role: "worker" });
    if (worker.healthUrl) {
      const checks = (service.checks ??= []);
      checks.push({ id: uniqueCheckId("worker-health", checks), type: "http", url: worker.healthUrl });
    }
    report.merged.push(worker.v1Id);
  }

  return { config: { version: 2, services }, report };
}

/** Reads the v1 apps list: `OBSY_APPS_CONFIG` (inline JSON), then `OBSY_APPS_CONFIG_PATH` (default /etc/obsy/apps.json). */
export async function readV1Apps(env: Record<string, string | undefined> = process.env): Promise<{ apps: unknown[]; source: string } | null> {
  const inline = env.OBSY_APPS_CONFIG;
  if (inline) {
    const parsed = parseJson(inline);
    if (parsed.ok && Array.isArray(parsed.value)) return { apps: parsed.value, source: "OBSY_APPS_CONFIG" };
  }
  const file = path.resolve(/* turbopackIgnore: true */ env.OBSY_APPS_CONFIG_PATH ?? "/etc/obsy/apps.json");
  let text: string;
  try {
    text = await readFile(/* turbopackIgnore: true */ file, "utf8");
  } catch (error) {
    // Missing, or a directory Docker created for a bind mount whose source did not exist: nothing to migrate.
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "EISDIR") return null;
    // Unreadable (EACCES, ...): fail, so services.json is not created empty and the migration is retried.
    throw error;
  }
  const parsed = parseJson(text);
  if (!parsed.ok) throw new Error(`${file} line ${parsed.line}, column ${parsed.column}: ${parsed.error}; fix it or remove it to start with an empty services.json`);
  if (!Array.isArray(parsed.value)) throw new Error(`${file}: must be a JSON array of apps; fix it or remove it to start with an empty services.json`);
  return { apps: parsed.value, source: file };
}

/** `docker inspect --type container <name>`: true, false when Docker says it does not exist, undefined when Docker cannot answer. */
export function dockerContainerExists(name: string): Promise<boolean | undefined> {
  return new Promise((resolve) => {
    execFile("docker", ["inspect", "--type", "container", "--format", "{{.Id}}", "--", name], { timeout: 4000 }, (error, _stdout, stderr) => {
      if (!error) return resolve(true);
      const text = `${stderr ?? ""} ${error.message}`;
      resolve(/no such (container|object)/i.test(text) ? false : undefined);
    });
  });
}

export type EnsureServicesConfigOptions = {
  /** The config directory (services.json and backups/ live here). */
  dir: string;
  /** Writes services.json: used for an already-valid migrated config. */
  save: (config: ServicesConfig) => Promise<unknown>;
  env?: Record<string, string | undefined>;
  containerExists?: (name: string) => Promise<boolean | undefined>;
  /** Obsy's networks and the v1 containers (default: `docker inspect`); null when Docker cannot be asked. */
  inspectNetwork?: (names: string[]) => Promise<NetworkContext | null>;
  now?: () => Date;
  log?: (message: string) => void;
};

export type EnsureResult = { created: false } | { created: true; source: string | null; report: MigrationReport };

/**
 * Creates services.json when it does not exist: migrated from the v1 config if there is one, else empty.
 * The migration report is written to backups/migration-<timestamp>.json.
 */
export async function ensureServicesConfigAt(options: EnsureServicesConfigOptions): Promise<EnsureResult> {
  const filePath = path.join(options.dir, "services.json");
  try {
    await access(filePath);
    return { created: false };
  } catch {
    // Missing: create it below.
  }
  const log = options.log ?? ((message: string) => console.log(`[obsy] ${message}`));
  const now = options.now ?? (() => new Date());
  const containerExists = options.containerExists ?? dockerContainerExists;

  const v1 = await readV1Apps(options.env);
  const names = (v1?.apps ?? []).flatMap((app) => (isObject(app) && typeof app.container === "string" ? [app.container] : []));
  const answers = new Map(await Promise.all(names.map(async (name) => [name, await containerExists(name)] as const)));
  const inspectNetwork = options.inspectNetwork ?? ((list: string[]) => inspectNetworkContext(list, { env: options.env }));
  const network = names.length ? await inspectNetwork(names).catch(() => null) : null;
  const { config, report } = migrateV1(v1?.apps ?? [], { containerExists: (name) => answers.get(name), network });

  const valid = validateServicesConfig(config);
  if (valid.ok) {
    await options.save(config);
  } else {
    // Should not happen (migrateV1 sanitizes), but never lose the user's apps: write it and let the UI show the errors.
    report.warnings.push(...valid.errors.map((error) => `validation: ${error}`));
    await mkdir(options.dir, { recursive: true });
    await writeFileAtomic(filePath, `${JSON.stringify(config, null, 2)}\n`);
  }

  const stamp = now().toISOString().replace(/:/g, "-");
  try {
    const backups = backupsDir(options.dir);
    await mkdir(backups, { recursive: true });
    await writeFile(path.join(backups, `migration-${stamp}.json`), `${JSON.stringify({ at: now().toISOString(), source: v1?.source ?? null, ...report }, null, 2)}\n`, { mode: 0o644 });
  } catch {
    // The report is informational.
  }

  if (v1) {
    log(`migrated ${v1.source} to ${filePath}: ${report.migrated.length} services (${report.migrated.join(", ") || "none"}), merged ${report.merged.join(", ") || "none"}, dropped ${report.dropped.join(", ") || "none"}`);
  } else {
    log(`created an empty ${filePath} (no v1 config to migrate)`);
  }
  return { created: true, source: v1?.source ?? null, report };
}
