// Finds running containers that Obsy does not monitor yet, for the "Add service" screen.
// One `docker ps`, one `docker inspect` (all running containers except Obsy itself), cached for 10 s.
// Read-only: never changes anything in Docker.

import { existsSync } from "node:fs";

import { defaultDockerRunner, type DockerRunner } from "./collector/docker";
import type { Check, Service, ServicesConfig } from "./config/types";
import { containerNetworkFromInspect, HOST_GATEWAY, matchesSelf, reachPort, selfHint, selfNetworks, urlFor, type ContainerNetwork, type InspectRow, type SelfNetworks } from "./docker-network";
import { slugify, uniqueId } from "./services/mutations";

export type DiscoveredPort = { container: number; host?: number; hostIp?: string };

export type DiscoveryCandidate = {
  container: string;
  image: string;
  composeProject: string | null;
  composeService: string | null;
  ports: DiscoveredPort[];
  hasHealthcheck: boolean;
  /**
   * What the suggested service's health rests on: `http` (a suggested check Obsy can reach), `docker` (no reachable
   * port, the container's Docker HEALTHCHECK), `none` (only whether the containers run).
   */
  healthSource: "http" | "docker" | "none";
  /** Why no http check is suggested although a port is published (shown as a hint on the card). */
  hint?: string;
  /** A service for the whole compose project (all its unmonitored containers); identical across the group. */
  suggested: Service;
};

export type DiscoveryResult = { candidates: DiscoveryCandidate[]; error?: string };

export const DISCOVERY_CACHE_MS = 10_000;
export const DOCKER_HEALTH_HINT = "Obsy can't reach this port; it will use the container's Docker healthcheck. To add an HTTP check, put Obsy on the container's network.";
export const NO_HEALTH_HINT = "Obsy can't reach this port, and the container has no Docker healthcheck: only whether it runs is watched. To add an HTTP check, put Obsy on the container's network.";

type RawContainer = {
  name: string;
  id: string;
  image: string;
  project: string | null;
  service: string | null;
  ports: DiscoveredPort[];
  hasHealthcheck: boolean;
  network: ContainerNetwork;
};

type PsRow = { ID?: string; Names?: string; Image?: string; State?: string };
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
  /** Whether Obsy runs in a container (default: /.dockerenv exists); only used when its own container is not listed. */
  inContainer?: boolean;
  /** Skip the 10 s cache. */
  refresh?: boolean;
};

type Listed = RawContainer & { inspect: InspectRow };
type Cache = { at: number; containers: Listed[] };
const globalForDiscovery = globalThis as typeof globalThis & { __obsyDiscovery?: Cache };

export function clearDiscoveryCache() {
  delete globalForDiscovery.__obsyDiscovery;
}

async function listRunning(run: DockerRunner): Promise<Listed[]> {
  const ps = parsePs((await run(["ps", "--no-trunc", "--format", "{{json .}}"], { timeoutMs: 5000 })).stdout);
  if (ps.length === 0) return [];
  const inspected = parseInspect((await run(["inspect", ...ps.map((row) => row.ID ?? (row.Names as string))], { timeoutMs: 8000, maxBuffer: 8 * 1024 * 1024 })).stdout);
  const byId = new Map(inspected.map((row) => [row.Id, row]));
  return ps.map((row) => {
    const info: InspectRow = byId.get(row.ID) ?? inspected.find((i) => i.Name?.replace(/^\//, "") === row.Names) ?? {};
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
      network: containerNetworkFromInspect(info),
      inspect: info,
    };
  });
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
  const hint = selfHint(env, hostname);
  const selfRow = cache.containers.find((c) => matchesSelf(c, hint));
  const self = selfNetworks(selfRow?.inspect, { hint, inContainer: options.inContainer ?? existsSync("/.dockerenv") });
  const unmonitored = cache.containers.filter((c) => !monitored.has(c.name) && c !== selfRow);

  const groups = new Map<string, RawContainer[]>();
  for (const container of unmonitored) {
    const key = container.project ? `project:${container.project}` : `container:${container.name}`;
    groups.set(key, [...(groups.get(key) ?? []), container]);
  }

  const takenIds = options.config.services.map((s) => s.id);
  const suggestions = new Map<string, Suggestion>();
  for (const [key, members] of groups) {
    const label = members[0].project ?? members[0].name;
    const id = uniqueId(slugify(label, "service"), [...takenIds, ...[...suggestions.values()].map((s) => s.service.id)]);
    suggestions.set(key, suggest(id, titleCase(label), members, self));
  }

  const candidates = unmonitored.map((c): DiscoveryCandidate => {
    const suggestion = suggestions.get(c.project ? `project:${c.project}` : `container:${c.name}`) as Suggestion;
    return {
      container: c.name,
      image: c.image,
      composeProject: c.project,
      composeService: c.service,
      ports: c.ports,
      hasHealthcheck: c.hasHealthcheck,
      healthSource: suggestion.healthSource,
      ...(suggestion.hint ? { hint: suggestion.hint } : {}),
      suggested: structuredClone(suggestion.service),
    };
  });
  return { candidates };
}

type Suggestion = { service: Service; healthSource: DiscoveryCandidate["healthSource"]; hint?: string };

function suggest(id: string, name: string, members: RawContainer[], self: SelfNetworks): Suggestion {
  const containers = members.map((c) => ({ name: c.name, role: WORKER_PATTERN.test(`${c.name} ${c.service ?? ""}`) ? ("worker" as const) : ("web" as const) }));
  // Prefer a web container's published port: workers rarely serve HTTP. Only published ports: an unpublished one is
  // as likely a database as a web server.
  const ordered = [...members].sort((a, b) => Number(containers.find((c) => c.name === a.name)?.role === "worker") - Number(containers.find((c) => c.name === b.name)?.role === "worker"));
  const published = ordered.flatMap((c) => c.ports.filter((p) => p.host !== undefined).map((port) => ({ c, port })));
  let check: Check | undefined;
  for (const { c, port } of published) {
    const reach = reachPort(self, c.network, port.container);
    // Obsy's own networks unknown: the host gateway is the best guess (as before), the user can fix it in the form.
    const target = reach.kind === "unknown" ? { host: HOST_GATEWAY, port: port.host as number } : reach.kind === "unreachable" ? undefined : reach;
    if (target) {
      check = { id: "http", type: "http", url: urlFor(target) };
      break;
    }
  }
  const port = published[0]?.port.host;
  const service: Service = { id, name, ...(port !== undefined ? { port } : {}), containers, ...(check ? { checks: [check] } : {}) };
  if (check) return { service, healthSource: "http" };
  const healthSource = members.some((c) => c.hasHealthcheck) ? "docker" : "none";
  return { service, healthSource, ...(published.length ? { hint: healthSource === "docker" ? DOCKER_HEALTH_HINT : NO_HEALTH_HINT } : {}) };
}
