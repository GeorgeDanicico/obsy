// How Obsy reaches a container's port: over a shared Docker network, through the host gateway, or on the host's loopback.
// Ports published only on 127.0.0.1 are invisible from inside a container (host.docker.internal is the bridge
// gateway, not the host's loopback), so a check URL must be picked per container, from `docker inspect` data.
// The deciding functions are pure; `inspectNetworkContext` is the one that asks Docker.

import { existsSync } from "node:fs";
import os from "node:os";

import { defaultDockerRunner, type DockerRunner } from "./collector/docker";

/** How Obsy's container reaches services published on the host. */
export const HOST_GATEWAY = "host.docker.internal";

/** The parts of a full `docker inspect` entry this module (and discovery) reads. */
export type InspectRow = {
  Id?: string;
  Name?: string;
  Config?: {
    Image?: string;
    Hostname?: string;
    Labels?: Record<string, string> | null;
    ExposedPorts?: Record<string, unknown> | null;
    Healthcheck?: { Test?: string[] } | null;
  };
  HostConfig?: { NetworkMode?: string };
  NetworkSettings?: {
    Ports?: Record<string, { HostIp?: string; HostPort?: string }[] | null> | null;
    Networks?: Record<string, { Aliases?: string[] | null; DNSNames?: string[] | null } | null> | null;
  };
};

export type PortBinding = { hostIp: string; hostPort: number };
/** A container's networks (by name, with the names Docker DNS answers to) and its tcp ports with their host bindings. */
export type ContainerNetwork = {
  name: string;
  id: string;
  networks: Record<string, { aliases: string[] }>;
  ports: { container: number; bindings: PortBinding[] }[];
  hasHealthcheck: boolean;
};

/**
 * Where Obsy itself runs:
 * - `host`: on the host (dev), or in a container with `network_mode: host`: the host's loopback is reachable;
 * - `container`: in a container attached to these user-defined networks;
 * - `unknown`: Docker could not tell (or Obsy runs in a container it cannot find).
 */
export type SelfNetworks = { kind: "host" } | { kind: "container"; name: string; networks: string[] } | { kind: "unknown" };

export type Reach =
  | { kind: "network"; host: string; port: number; network: string }
  | { kind: "host-gateway"; host: string; port: number }
  | { kind: "loopback"; host: string; port: number }
  | { kind: "unreachable"; reason: string }
  | { kind: "unknown" };

/** Networks without Docker DNS for container names. */
const BUILTIN_NETWORKS = new Set(["bridge", "host", "none"]);
const ALL_INTERFACES = new Set(["", "0.0.0.0", "::"]);
const LOOPBACK = /^(127\.\d+\.\d+\.\d+|::1|localhost)$/i;
const DNS_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i;
const CONTAINER_ID_LIKE = /^[0-9a-f]{12,64}$/;

const stripSlash = (name: string | undefined) => (name ?? "").replace(/^\//, "");

export function containerNetworkFromInspect(row: InspectRow): ContainerNetwork {
  const networks: ContainerNetwork["networks"] = {};
  for (const [network, endpoint] of Object.entries(row.NetworkSettings?.Networks ?? {})) {
    networks[network] = { aliases: [...new Set([...(endpoint?.Aliases ?? []), ...(endpoint?.DNSNames ?? [])])] };
  }
  const exposed = Object.keys(row.Config?.ExposedPorts ?? {});
  const published = row.NetworkSettings?.Ports ?? {};
  const byPort = new Map<number, PortBinding[]>();
  for (const key of new Set([...exposed, ...Object.keys(published)])) {
    const [portText, protocol = "tcp"] = key.split("/");
    const container = Number(portText);
    if (protocol !== "tcp" || !Number.isInteger(container)) continue;
    const bindings = (published[key] ?? []).flatMap((b) => (b.HostPort && Number.isInteger(Number(b.HostPort)) ? [{ hostIp: b.HostIp ?? "", hostPort: Number(b.HostPort) }] : []));
    byPort.set(container, [...(byPort.get(container) ?? []), ...bindings]);
  }
  const test = row.Config?.Healthcheck?.Test;
  return {
    name: stripSlash(row.Name),
    id: row.Id ?? "",
    networks,
    ports: [...byPort].map(([container, bindings]) => ({ container, bindings })).sort((a, b) => a.container - b.container),
    hasHealthcheck: !!test?.length && test[0] !== "NONE",
  };
}

/** Obsy's own container name from the environment: OBSY_CONTAINER_NAME, else a container-id-like host name. */
export function selfHint(env: Record<string, string | undefined>, hostname: string | undefined): string | null {
  const named = env.OBSY_CONTAINER_NAME?.trim();
  if (named) return named;
  const host = hostname?.trim().toLowerCase();
  return host && CONTAINER_ID_LIKE.test(host) ? host : null;
}

/** Whether an inspected container is the one `hint` names (a name, or an id / id prefix). */
export function matchesSelf(container: { name: string; id: string }, hint: string | null): boolean {
  if (!hint) return false;
  if (container.name === hint) return true;
  if (!CONTAINER_ID_LIKE.test(hint) || container.id.length < 12) return false;
  return container.id.startsWith(hint) || hint.startsWith(container.id.slice(0, 12));
}

/**
 * Obsy's networks from its own inspect entry. Without one: `host` when nothing says Obsy is containerized
 * (no OBSY_CONTAINER_NAME, no container-id host name, no /.dockerenv), else `unknown`.
 */
export function selfNetworks(self: InspectRow | undefined, options: { hint: string | null; inContainer: boolean }): SelfNetworks {
  if (!self) return options.hint || options.inContainer ? { kind: "unknown" } : { kind: "host" };
  const names = Object.keys(self.NetworkSettings?.Networks ?? {});
  if (self.HostConfig?.NetworkMode === "host" || names.includes("host")) return { kind: "host" };
  return { kind: "container", name: stripSlash(self.Name), networks: names.filter((n) => !BUILTIN_NETWORKS.has(n)) };
}

/** The name to use in a URL on `network`: the container name when it is a plain DNS label, else an alias that is. */
function dnsNameOn(target: ContainerNetwork, network: string): string {
  if (DNS_LABEL.test(target.name)) return target.name;
  const aliases = target.networks[network]?.aliases ?? [];
  const shortId = target.id.slice(0, 12);
  return aliases.find((a) => DNS_LABEL.test(a) && a !== shortId) ?? (shortId || target.name);
}

/**
 * The best way for Obsy to reach `containerPort` of `target`:
 * a shared user-defined network → `<name>:<containerPort>`; published on all interfaces → `host.docker.internal:<hostPort>`
 * (`127.0.0.1` when Obsy runs on the host); published on loopback → `127.0.0.1:<hostPort>` only when Obsy runs on the host.
 * `hostPort` limits the published bindings considered (a v1 URL names one).
 */
export function reachPort(self: SelfNetworks, target: ContainerNetwork, containerPort: number, hostPort?: number): Reach {
  if (self.kind === "container") {
    const shared = self.networks.find((network) => !BUILTIN_NETWORKS.has(network) && network in target.networks);
    if (shared) return { kind: "network", host: dnsNameOn(target, shared), port: containerPort, network: shared };
  }
  const bindings = (target.ports.find((p) => p.container === containerPort)?.bindings ?? []).filter((b) => hostPort === undefined || b.hostPort === hostPort);
  const open = bindings.find((b) => ALL_INTERFACES.has(b.hostIp));
  if (open) return self.kind === "host" ? { kind: "loopback", host: "127.0.0.1", port: open.hostPort } : { kind: "host-gateway", host: HOST_GATEWAY, port: open.hostPort };
  // Published on one specific, non-loopback host address: that address works from anywhere.
  const specific = bindings.find((b) => !LOOPBACK.test(b.hostIp));
  if (specific) return { kind: "host-gateway", host: specific.hostIp.includes(":") ? `[${specific.hostIp}]` : specific.hostIp, port: specific.hostPort };
  const loopback = bindings.find((b) => LOOPBACK.test(b.hostIp));
  if (self.kind === "host") {
    if (loopback) return { kind: "loopback", host: "127.0.0.1", port: loopback.hostPort };
    return { kind: "unreachable", reason: `port ${containerPort} is not published on the host` };
  }
  if (self.kind === "unknown") return { kind: "unknown" };
  if (loopback) return { kind: "unreachable", reason: `port ${loopback.hostPort} is published only on the host's loopback (${loopback.hostIp}) and Obsy shares no Docker network with ${target.name}` };
  return { kind: "unreachable", reason: `port ${containerPort} is not published and Obsy shares no Docker network with ${target.name}` };
}

/** `base` (an http(s) URL string or "/path") with the host and port of a reachable `reach`. */
export function urlFor(reach: { host: string; port: number }, base: string | URL = "/", protocol = "http:"): string {
  const url = typeof base === "string" && base.startsWith("/") ? new URL(`${protocol}//placeholder${base}`) : new URL(base);
  url.hostname = reach.host;
  url.port = String(reach.port);
  return url.toString();
}

export type NetworkContext = { self: SelfNetworks; containers: ReadonlyMap<string, ContainerNetwork> };

const parseInspectArray = (stdout: string): InspectRow[] => {
  try {
    const parsed = JSON.parse(stdout) as unknown;
    return Array.isArray(parsed) ? (parsed as InspectRow[]) : [];
  } catch {
    return [];
  }
};

async function inspectRows(run: DockerRunner, names: string[]): Promise<InspectRow[] | null> {
  if (!names.length) return [];
  try {
    return parseInspectArray((await run(["inspect", "--type", "container", "--", ...names], { timeoutMs: 6000, maxBuffer: 8 * 1024 * 1024 })).stdout);
  } catch (error) {
    // Docker exits non-zero when some name is missing, but still prints the ones it found.
    const { stdout, stderr } = (error ?? {}) as { stdout?: string; stderr?: string };
    return /no such (container|object)/i.test(stderr ?? "") ? parseInspectArray(stdout ?? "[]") : null;
  }
}

/** One `docker inspect` of Obsy itself and `names`; `null` when Docker cannot be asked. */
export async function inspectNetworkContext(
  names: string[],
  options: { run?: DockerRunner; env?: Record<string, string | undefined>; hostname?: string; inContainer?: boolean } = {},
): Promise<NetworkContext | null> {
  const run = options.run ?? defaultDockerRunner;
  const env = options.env ?? process.env;
  const hint = selfHint(env, options.hostname ?? env.HOSTNAME ?? (env === process.env ? os.hostname() : undefined));
  const inContainer = options.inContainer ?? existsSync("/.dockerenv");
  const rows = await inspectRows(run, [...new Set([...names, ...(hint ? [hint] : [])])]);
  if (!rows) return null;
  const parsed = rows.map((row) => ({ row, net: containerNetworkFromInspect(row) }));
  const selfRow = parsed.find((p) => matchesSelf(p.net, hint))?.row;
  return { self: selfNetworks(selfRow, { hint, inContainer }), containers: new Map(parsed.map((p) => [p.net.name, p.net])) };
}
