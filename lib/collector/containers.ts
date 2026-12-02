// One containers pass: inspect all, stats for the running ones, health from the latest check result → AppMetrics.

import type { AppEntry } from "./apps";
import { inspectContainers, parsePair, readDockerStats, type DockerInspect, type DockerRunner, type DockerStat } from "./docker";
import { numberOrZero } from "./host";
import type { AppMetrics, CheckResultFeed } from "./snapshot";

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

/**
 * Offline when stopped; degraded when running but Docker reports it unhealthy (Service down fires for that too) or the
 * latest http check failed; live otherwise. A healthcheck still `starting` is not unhealthy.
 */
export function appMetrics(app: AppEntry, inspected: DockerInspect | undefined, stat: DockerStat | undefined, checkOk: boolean | undefined, now: number): AppMetrics {
  if (!inspected) return unknownApp(app, now, "Container not found");
  const state = inspected.State;
  const running = Boolean(state?.Running);
  const health = state?.Health?.Status ?? "none";
  const live = running && health !== "unhealthy" && checkOk !== false;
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

export async function collectContainers(options: { run: DockerRunner; apps: readonly AppEntry[]; checks?: CheckResultFeed; now: () => number }): Promise<ContainersReading> {
  const { run, apps, checks, now } = options;
  const names = [...new Set(apps.map((app) => app.container))];
  const inspected = await inspectContainers(run, names);
  if (!inspected.available) return { dockerAvailable: false, apps: apps.map((app) => unknownApp(app, now())) };

  const isRunning = (name: string) => Boolean(inspected.containers.get(name)?.State?.Running);
  const running = names.filter(isRunning);
  const stats = await readDockerStats(run, running);
  // The service's latest http check result (the checks job runs it; no extra request here). None yet: Docker state decides.
  const checkOk = (app: AppEntry) => (app.healthCheck && isRunning(app.container) ? checks?.get(`${app.serviceId}:${app.healthCheck.id}`)?.ok : undefined);
  const at = now();
  return {
    dockerAvailable: true,
    apps: apps.map((app) => appMetrics(app, inspected.containers.get(app.container), stats.get(app.container), checkOk(app), at)),
  };
}
