// services.json → the `apps` list of `DashboardMetrics`: one app per monitored container.
// The one place app ids are made, so the dashboard, the Logs page and restarts agree on them.

import { flattenContainers, getServicesConfig } from "../config/services";
import type { ContainerRole, HttpCheck, ServicesConfig } from "../config/types";
import type { MonitoredApp } from "./snapshot";

export type AppEntry = MonitoredApp & {
  serviceId: string;
  role: ContainerRole;
  /** The service's main container (its first `web` container, else its first one): its id is the service id. */
  primary: boolean;
  /** The check that decides "live" for this container: the service's first http check, on the main container only. */
  healthCheck?: HttpCheck;
};

export type ResolvedApp = { id: string; name: string; serviceId: string; container: string; role: ContainerRole };

const MAX_ID_LENGTH = 64;

/**
 * Ids: the main container gets the service id; any other gets `<serviceId>-<role>` when no other container of
 * the service has that role (and the role isn't "other"), else `<serviceId>-<container>`. Clashes get `-2`, `-3`, ….
 * A v1 worker migrated into its parent (`expense-tracker-worker`) keeps its old id this way.
 */
export function mapServicesToApps(config: ServicesConfig): AppEntry[] {
  const containers = flattenContainers(config);
  const servicesById = new Map(config.services.map((service) => [service.id, service]));
  const taken = new Set<string>();
  const unique = (base: string) => {
    const trimmed = base.slice(0, MAX_ID_LENGTH);
    let id = trimmed;
    for (let n = 2; taken.has(id); n += 1) id = `${trimmed.slice(0, MAX_ID_LENGTH - String(n).length - 1)}-${n}`;
    taken.add(id);
    return id;
  };

  // Service ids first, so a container id can never take a service's own id.
  for (const service of config.services) if (service.containers?.length) taken.add(service.id);

  const apps: AppEntry[] = [];
  for (const service of config.services) {
    const own = containers.filter((container) => container.serviceId === service.id);
    if (!own.length) continue;
    const primary = own.find((container) => container.role === "web") ?? own[0];
    const healthCheck = servicesById.get(service.id)?.checks?.find((check): check is HttpCheck => check.type === "http");

    for (const container of own) {
      const isPrimary = container === primary;
      let id: string;
      let name: string;
      if (isPrimary) {
        id = service.id;
        name = service.name;
      } else {
        const roleIsUnique = container.role !== "other" && own.filter((other) => other !== primary && other.role === container.role).length === 1;
        id = unique(`${service.id}-${roleIsUnique ? container.role : container.container}`);
        name = container.role !== "other" ? `${service.name} ${container.role}` : `${service.name} (${container.container})`;
      }
      apps.push({
        id,
        name,
        container: container.container,
        ...(isPrimary && container.port !== undefined ? { port: container.port } : {}),
        ...(container.accent !== undefined ? { accent: container.accent } : {}),
        serviceId: service.id,
        role: container.role,
        primary: isPrimary,
        ...(isPrimary && healthCheck ? { healthCheck } : {}),
      });
    }
  }
  return apps;
}

/** The current apps, from services.json. */
export async function listApps(getConfig: () => Promise<ServicesConfig> = getServicesConfig): Promise<AppEntry[]> {
  return mapServicesToApps(await getConfig());
}

/** An app id (from `DashboardMetrics.apps`, the Logs page, the restart route) → its service and container. */
export function resolveAppIdIn(apps: readonly AppEntry[], id: string): ResolvedApp | undefined {
  const app = apps.find((candidate) => candidate.id === id);
  return app ? { id: app.id, name: app.name, serviceId: app.serviceId, container: app.container, role: app.role } : undefined;
}

export async function resolveAppId(id: string, getConfig?: () => Promise<ServicesConfig>): Promise<ResolvedApp | undefined> {
  return resolveAppIdIn(await listApps(getConfig), id);
}
