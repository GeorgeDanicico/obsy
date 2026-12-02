// Restarting a monitored container by its app id.

import type { ServicesConfig } from "../config/types";
import { resolveAppId } from "./apps";
import { dockerAvailable, defaultDockerRunner, type DockerRunner } from "./docker";

export type RestartResult =
  | { ok: true; app: { id: string; serviceId: string; container: string } }
  | { ok: false; status: 403 | 404 | 500 | 503; error: string };

export function isRestartEnabled() {
  return process.env.OBSY_DISABLE_RESTART !== "true";
}

/**
 * Restarts a container by its app id (see `apps.ts`). Only containers listed in services.json can be
 * restarted; a raw container name from the client is never used.
 */
export async function restartApp(id: string, deps: { run?: DockerRunner; getConfig?: () => Promise<ServicesConfig> } = {}): Promise<RestartResult> {
  const run = deps.run ?? defaultDockerRunner;
  if (!isRestartEnabled()) return { ok: false, status: 403, error: "Container restarts are disabled" };

  const app = await resolveAppId(id, deps.getConfig);
  if (!app) return { ok: false, status: 404, error: "Application is not configured" };

  if (!(await dockerAvailable(run))) return { ok: false, status: 503, error: "Docker is not available" };

  try {
    // `docker restart` waits up to 10s for a graceful stop before killing the container.
    await run(["restart", "--", app.container], { timeoutMs: 30_000 });
    return { ok: true, app: { id: app.id, serviceId: app.serviceId, container: app.container } };
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim();
    return { ok: false, status: 500, error: stderr || "Docker could not restart the container" };
  }
}
