// services.json: what Obsy monitors. Created (or migrated from v1) on first use.

import { configDir } from "./dir";
import { sharedConfigFile, type ConfigFile, type ConfigFileStatus } from "./file-store";
import { ensureServicesConfigAt, type EnsureResult } from "./migrate";
import type { MonitoredContainer, Service, ServicesConfig } from "./types";
import { validateServicesConfig } from "./validate";

export const SERVICES_FILE = "services.json";

const emptyConfig = (): ServicesConfig => ({ version: 2, services: [] });

function servicesFile(): ConfigFile<ServicesConfig> {
  return sharedConfigFile<ServicesConfig>({ fileName: SERVICES_FILE, validate: validateServicesConfig, defaultValue: emptyConfig, dir: configDir() });
}

const globalForServices = globalThis as typeof globalThis & { __obsyServicesEnsured?: Map<string, Promise<EnsureResult>> };

/**
 * Makes sure services.json exists, migrating the v1 apps config once per process and directory.
 * A failed attempt is forgotten so the next call tries again.
 */
export function ensureServicesConfig(): Promise<EnsureResult> {
  const dir = configDir();
  const ensured = (globalForServices.__obsyServicesEnsured ??= new Map());
  let pending = ensured.get(dir);
  if (!pending) {
    const file = servicesFile();
    pending = ensureServicesConfigAt({ dir, save: (config) => file.save(config) });
    pending.catch((error: unknown) => {
      ensured.delete(dir);
      console.error(`[obsy] could not create ${SERVICES_FILE}: ${error instanceof Error ? error.message : String(error)}`);
    });
    ensured.set(dir, pending);
  }
  return pending;
}

/** The current services config (last valid version if the file is being edited into an invalid state). Frozen. */
export async function getServicesConfig(): Promise<ServicesConfig> {
  await ensureServicesConfig().catch(() => {});
  return servicesFile().get();
}

/** Validates and writes services.json (with a backup). Throws `ConfigValidationError` listing the problems. */
export async function saveServicesConfig(config: ServicesConfig): Promise<ServicesConfig> {
  await ensureServicesConfig().catch(() => {});
  return servicesFile().save(config);
}

export function getServicesConfigStatus(): ConfigFileStatus {
  return servicesFile().status();
}

export async function findService(id: string): Promise<Service | undefined> {
  return (await getServicesConfig()).services.find((service) => service.id === id);
}

/** Every container of every service, in config order. */
export function flattenContainers(config: ServicesConfig): MonitoredContainer[] {
  return config.services.flatMap((service) =>
    (service.containers ?? []).map((container) => ({
      serviceId: service.id,
      serviceName: service.name,
      ...(service.accent !== undefined ? { accent: service.accent } : {}),
      ...(service.port !== undefined ? { port: service.port } : {}),
      container: container.name,
      role: container.role,
    })),
  );
}

export async function listMonitoredContainers(): Promise<MonitoredContainer[]> {
  return flattenContainers(await getServicesConfig());
}
