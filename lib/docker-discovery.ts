// Finds running containers that Obsy does not monitor yet, for the "Add service" screen.
// One `docker ps`, one `docker inspect` (all running containers except Obsy itself), cached for 10 s.
// Read-only: never changes anything in Docker.

import { defaultDockerRunner, type DockerRunner } from "./collector/docker";
import type { Check, Service, ServicesConfig } from "./config/types";
import { slugify, uniqueId } from "./services/mutations";

export type DiscoveredPort = { container: number; host?: number; hostIp?: string };

export type DiscoveryCandidate = {
  container: string;
  image: string;
  composeProject: string | null;
  composeService: string | null;
  ports: DiscoveredPort[];
  hasHealthcheck: boolean;
  /** A service for the whole compose project (all its unmonitored containers); identical across the group. */
  suggested: Service;
};

export type DiscoveryResult = { candidates: DiscoveryCandidate[]; error?: string };

export const DISCOVERY_CACHE_MS = 10_000;
/** How Obsy's container reaches services published on the host. */
export const HOST_GATEWAY = "host.docker.internal";

type RawContainer = {
  name: string;
  id: string;
  image: string;
  project: string | null;
  service: string | null;
  ports: DiscoveredPort[];
  hasHealthcheck: boolean;
};

type PsRow = { ID?: string; Names?: string; Image?: string; State?: string };
type InspectRow = {
  Id?: string;
  Name?: string;
  Config?: { Image?: string; Labels?: Record<string, string> | null; ExposedPorts?: Record<string, unknown> | null; Healthcheck?: { Test?: string[] } | null };
  NetworkSettings?: { Ports?: Record<string, { HostIp?: string; HostPort?: string }[] | null> | null };
};

const parseJsonSafe = <T>(text: string): T | undefined => {
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
};

export function parsePs(stdout: string): PsRow[] {
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => parseJsonSafe<PsRow>(line))
    .filter((row): row is PsRow => !!row && typeof row.Names === "string" && row.State !== "exited");
}

function portsOf(row: InspectRow): DiscoveredPort[] {
  const byPort = new Map<number, DiscoveredPort>();
  const exposed = new Set(Object.keys(row.Config?.ExposedPorts ?? {}));
  const published = row.NetworkSettings?.Ports ?? {};
  for (const key of new Set([...exposed, ...Object.keys(published)])) {
    const [portText, protocol = "tcp"] = key.split("/");
    const container = Number(portText);
    if (protocol !== "tcp" || !Number.isInteger(container)) continue;
    const binding = (published[key] ?? []).find((b) => b.HostPort && Number.isInteger(Number(b.HostPort)));
    byPort.set(container, binding ? { container, host: Number(binding.HostPort), ...(binding.HostIp ? { hostIp: binding.HostIp } : {}) } : { container });
  }
  return [...byPort.values()].sort((a, b) => a.container - b.container);
}

export function parseInspect(stdout: string): InspectRow[] {
  const parsed = parseJsonSafe<unknown>(stdout);
  return Array.isArray(parsed) ? (parsed as InspectRow[]) : [];
}

const titleCase = (text: string) =>
  text
    .split(/[-_.\s]+/)
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(" ");

const WORKER_PATTERN = /worker|queue|job/i;

export type DiscoverOptions = {
  run?: DockerRunner;
  config: ServicesConfig;
  env?: Record<string, string | undefined>;
  hostname?: string;
  now?: () => number;
  /** Skip the 10 s cache. */
  refresh?: boolean;
};

type Cache = { at: number; containers: RawContainer[] };
const globalForDiscovery = globalThis as typeof globalThis & { __obsyDiscovery?: Cache };

export function clearDiscoveryCache() {
  delete globalForDiscovery.__obsyDiscovery;
}

async function listRunning(run: DockerRunner): Promise<RawContainer[]> {
  const ps = parsePs((await run(["ps", "--no-trunc", "--format", "{{json .}}"], { timeoutMs: 5000 })).stdout);
  if (ps.length === 0) return [];
  const inspected = parseInspect((await run(["inspect", ...ps.map((row) => row.ID ?? (row.Names as string))], { timeoutMs: 8000, maxBuffer: 8 * 1024 * 1024 })).stdout);
  const byId = new Map(inspected.map((row) => [row.Id, row]));
  return ps.map((row) => {
    const info = byId.get(row.ID) ?? inspected.find((i) => i.Name?.replace(/^\//, "") === row.Names) ?? {};
    const labels = info.Config?.Labels ?? {};
    const test = info.Config?.Healthcheck?.Test;
    return {
      name: row.Names as string,
      id: row.ID ?? info.Id ?? "",
      image: info.Config?.Image ?? row.Image ?? "",
      project: labels["com.docker.compose.project"] || null,
      service: labels["com.docker.compose.service"] || null,
      ports: portsOf(info),
      hasHealthcheck: !!test && test[0] !== "NONE",
    };
  });
}

function isSelf(container: RawContainer, env: Record<string, string | undefined>, hostname: string | undefined): boolean {
  const named = env.OBSY_CONTAINER_NAME?.trim();
  if (named && container.name === named) return true;
  // Docker sets a container's hostname to the first 12 hex digits of its id; any other host name says nothing.
  const host = hostname?.trim().toLowerCase();
  if (!host || !/^[0-9a-f]{12,64}$/.test(host) || container.id.length < 12) return false;
  return container.id.startsWith(host) || host.startsWith(container.id.slice(0, 12));
}

export async function discoverCandidates(options: DiscoverOptions): Promise<DiscoveryResult> {
  const run = options.run ?? defaultDockerRunner;
  const env = options.env ?? process.env;
  const hostname = options.hostname ?? env.HOSTNAME;
  const now = options.now ?? Date.now;

  let cache = globalForDiscovery.__obsyDiscovery;
  if (options.refresh || !cache || now() - cache.at > DISCOVERY_CACHE_MS) {
    try {
      cache = { at: now(), containers: await listRunning(run) };
      globalForDiscovery.__obsyDiscovery = cache;
    } catch (error) {
      return { candidates: [], error: `Docker is not reachable: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}` };
    }
  }

  const monitored = new Set(options.config.services.flatMap((s) => (s.containers ?? []).map((c) => c.name)));
  const unmonitored = cache.containers.filter((c) => !monitored.has(c.name) && !isSelf(c, env, hostname));

  const groups = new Map<string, RawContainer[]>();
  for (const container of unmonitored) {
    const key = container.project ? `project:${container.project}` : `container:${container.name}`;
    groups.set(key, [...(groups.get(key) ?? []), container]);
  }

  const takenIds = options.config.services.map((s) => s.id);
  const suggestions = new Map<string, Service>();
  for (const [key, members] of groups) {
    const label = members[0].project ?? members[0].name;
    const id = uniqueId(slugify(label, "service"), [...takenIds, ...[...suggestions.values()].map((s) => s.id)]);
    suggestions.set(key, suggest(id, titleCase(label), members));
  }

  const candidates = unmonitored.map((c): DiscoveryCandidate => ({
    container: c.name,
    image: c.image,
    composeProject: c.project,
    composeService: c.service,
    ports: c.ports,
    hasHealthcheck: c.hasHealthcheck,
    suggested: structuredClone(suggestions.get(c.project ? `project:${c.project}` : `container:${c.name}`) as Service),
  }));
  return { candidates };
}

function suggest(id: string, name: string, members: RawContainer[]): Service {
  const containers = members.map((c) => ({ name: c.name, role: WORKER_PATTERN.test(`${c.name} ${c.service ?? ""}`) ? ("worker" as const) : ("web" as const) }));
  // Prefer a web container's published port: workers rarely serve HTTP.
  const ordered = [...members].sort((a, b) => Number(containers.find((c) => c.name === a.name)?.role === "worker") - Number(containers.find((c) => c.name === b.name)?.role === "worker"));
  const published = ordered.flatMap((c) => c.ports).find((p) => p.host !== undefined);
  const checks: Check[] = published?.host !== undefined ? [{ id: "http", type: "http", url: `http://${HOST_GATEWAY}:${published.host}/` }] : [];
  return { id, name, containers, ...(checks.length > 0 ? { checks, port: published?.host } : {}) };
}
