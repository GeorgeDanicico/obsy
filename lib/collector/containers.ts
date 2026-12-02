// One containers pass: inspect all, stats for the running ones, probe health checks → AppMetrics.

import type { AppEntry } from "./apps";
import { inspectContainers, parsePair, readDockerStats, type DockerInspect, type DockerRunner, type DockerStat } from "./docker";
import { numberOrZero } from "./host";
import type { ProbeFn } from "./probe";
import type { AppMetrics } from "./snapshot";

function publicFields(app: AppEntry) {
  return {
    id: app.id,
    name: app.name,
    container: app.container,
    ...(app.port !== undefined ? { port: app.port } : {}),
    ...(app.accent !== undefined ? { accent: app.accent } : {}),
    serviceId: app.serviceId,
    role: app.role,
  };
}

function uptimeSeconds(startedAt: string | undefined, now: number) {
  if (!startedAt) return 0;
  const started = Date.parse(startedAt);
  return Number.isFinite(started) ? Math.max(0, (now - started) / 1000) : 0;
}

export function unknownApp(app: AppEntry, now: number, error = "Docker is not available"): AppMetrics {
  return {
    ...publicFields(app),
    status: "unknown",
    health: "unknown",
    cpuPercent: 0,
    memoryBytes: 0,
    memoryLimitBytes: 0,
    memoryPercent: 0,
    networkRxBytes: 0,
    networkTxBytes: 0,
    blockReadBytes: 0,
    blockWriteBytes: 0,
    uptimeSeconds: 0,
    restartCount: 0,
    image: "—",
    lastChecked: new Date(now).toISOString(),
    error,
  };
}

/** Same status rules as v1: offline when stopped; live when running and not unhealthy, or when the health check passes. */
export function appMetrics(app: AppEntry, inspected: DockerInspect | undefined, stat: DockerStat | undefined, probeOk: boolean | undefined, now: number): AppMetrics {
  if (!inspected) return unknownApp(app, now, "Container not found");
  const state = inspected.State;
  const running = Boolean(state?.Running);
  const health = state?.Health?.Status ?? "none";
  const live = probeOk ?? (running && health !== "unhealthy");
  const memory = parsePair(stat?.MemUsage);
  const network = parsePair(stat?.NetIO);
  const block = parsePair(stat?.BlockIO);
  return {
    ...publicFields(app),
    status: !running ? "offline" : live ? "live" : "degraded",
    health,
    cpuPercent: numberOrZero(stat?.CPUPerc),
    memoryBytes: memory[0],
    memoryLimitBytes: memory[1],
    memoryPercent: numberOrZero(stat?.MemPerc),
    networkRxBytes: network[0],
    networkTxBytes: network[1],
    blockReadBytes: block[0],
    blockWriteBytes: block[1],
    uptimeSeconds: uptimeSeconds(state?.StartedAt, now),
    restartCount: inspected.RestartCount ?? 0,
    image: inspected.Config?.Image ?? "—",
    lastChecked: new Date(now).toISOString(),
  };
}

export type ContainersReading = { dockerAvailable: boolean; apps: AppMetrics[] };

export async function collectContainers(options: { run: DockerRunner; apps: readonly AppEntry[]; probe: ProbeFn; now: () => number }): Promise<ContainersReading> {
  const { run, apps, probe, now } = options;
  const names = [...new Set(apps.map((app) => app.container))];
  const inspected = await inspectContainers(run, names);
  if (!inspected.available) return { dockerAvailable: false, apps: apps.map((app) => unknownApp(app, now())) };

  const isRunning = (name: string) => Boolean(inspected.containers.get(name)?.State?.Running);
  const running = names.filter(isRunning);
  const [stats, probes] = await Promise.all([
    readDockerStats(run, running),
    Promise.all(apps.map((app) => (app.healthCheck && isRunning(app.container) ? probe(app.healthCheck).catch(() => false) : Promise.resolve(undefined)))),
  ]);
  const at = now();
  return {
    dockerAvailable: true,
    apps: apps.map((app, index) => appMetrics(app, inspected.containers.get(app.container), stats.get(app.container), probes[index], at)),
  };
}
