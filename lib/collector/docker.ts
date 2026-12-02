// The Docker CLI: version, one `docker inspect` for all containers, one `docker stats` for the running ones.

import { execFile } from "node:child_process";

import type { DockerHealthStatus } from "./snapshot";

export type DockerRunResult = { stdout: string; stderr: string };
/** Runs `docker <args>`. Rejects on a non-zero exit with an error that carries `stdout`/`stderr` when there were any. */
export type DockerRunner = (args: string[], options: { timeoutMs: number; maxBuffer?: number }) => Promise<DockerRunResult>;

export type DockerInspect = {
  Name?: string;
  State?: {
    Running?: boolean;
    StartedAt?: string;
    Status?: string;
    Health?: { Status?: DockerHealthStatus };
  };
  RestartCount?: number;
  Config?: { Image?: string };
};

export type DockerStat = {
  Name?: string;
  CPUPerc?: string;
  MemUsage?: string;
  MemPerc?: string;
  NetIO?: string;
  BlockIO?: string;
};

export const defaultDockerRunner: DockerRunner = (args, options) =>
  new Promise((resolve, reject) => {
    execFile("docker", args, { timeout: options.timeoutMs, maxBuffer: options.maxBuffer ?? 1024 * 1024, encoding: "utf8" }, (error, stdout, stderr) => {
      if (error) {
        reject(Object.assign(error, { stdout: stdout ?? "", stderr: stderr ?? "" }));
        return;
      }
      resolve({ stdout, stderr });
    });
  });

const outputOf = (error: unknown) => {
  const { stdout, stderr } = (error ?? {}) as { stdout?: unknown; stderr?: unknown };
  return { stdout: typeof stdout === "string" ? stdout : "", stderr: typeof stderr === "string" ? stderr : "" };
};

export function parseHumanBytes(value: string | undefined) {
  if (!value) return 0;
  const match = value.trim().match(/^([\d.]+)\s*([kmgtpe]?i?b)?$/i);
  if (!match) return 0;
  const amount = Number.parseFloat(match[1]);
  const unit = (match[2] ?? "b").toLowerCase();
  const powers: Record<string, number> = {
    b: 0,
    kb: 1,
    kib: 1,
    mb: 2,
    mib: 2,
    gb: 3,
    gib: 3,
    tb: 4,
    tib: 4,
    pb: 5,
    pib: 5,
  };
  return amount * 1024 ** (powers[unit] ?? 0);
}

export function parsePair(value: string | undefined) {
  const [first = "", second = ""] = (value ?? "").split("/").map((part) => part.trim());
  return [parseHumanBytes(first), parseHumanBytes(second)] as const;
}

export async function dockerAvailable(run: DockerRunner): Promise<boolean> {
  try {
    await run(["version", "--format", "{{.Server.Version}}"], { timeoutMs: 2500 });
    return true;
  } catch {
    return false;
  }
}

export type InspectResult = {
  /** false when the Docker daemon could not be reached (or answered with something unreadable). */
  available: boolean;
  /** By container name; a configured container that does not exist is missing from the map. */
  containers: Map<string, DockerInspect>;
};

const NOT_FOUND = /no such (container|object)/i;

/** Only the fields Obsy reads, one JSON object per line: much smaller than the full inspect output. */
export const INSPECT_FORMAT = '{"Name":{{json .Name}},"State":{{json .State}},"RestartCount":{{json .RestartCount}},"Config":{"Image":{{json .Config.Image}}}}';

function parseInspect(stdout: string): Map<string, DockerInspect> | null {
  const containers = new Map<string, DockerInspect>();
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as DockerInspect;
      if (entry && typeof entry === "object") containers.set((entry.Name ?? "").replace(/^\//, ""), entry);
    } catch {
      return null;
    }
  }
  return containers;
}

/**
 * One `docker inspect` for every name. Docker exits non-zero when some container is missing but still prints
 * the ones it found, so that case is a success with fewer entries.
 */
export async function inspectContainers(run: DockerRunner, names: string[]): Promise<InspectResult> {
  if (!names.length) return { available: await dockerAvailable(run), containers: new Map() };
  try {
    const { stdout } = await run(["inspect", "--type", "container", "--format", INSPECT_FORMAT, "--", ...names], { timeoutMs: 5000, maxBuffer: 4 * 1024 * 1024 });
    const containers = parseInspect(stdout);
    return containers ? { available: true, containers } : { available: false, containers: new Map() };
  } catch (error) {
    const { stdout, stderr } = outputOf(error);
    if (NOT_FOUND.test(stderr)) {
      return { available: true, containers: parseInspect(stdout) ?? new Map() };
    }
    return { available: false, containers: new Map() };
  }
}

/** One `docker stats --no-stream` for the running containers, by name. Empty on failure. */
export async function readDockerStats(run: DockerRunner, containers: string[]): Promise<Map<string, DockerStat>> {
  if (!containers.length) return new Map();
  try {
    const { stdout } = await run(["stats", "--no-stream", "--format", "{{json .}}", "--", ...containers], { timeoutMs: 8000, maxBuffer: 1024 * 1024 });
    const stats = stdout
      .trim()
      .split("\n")
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as DockerStat];
        } catch {
          return [];
        }
      });
    return new Map(stats.map((stat) => [stat.Name ?? "", stat]));
  } catch {
    return new Map();
  }
}
