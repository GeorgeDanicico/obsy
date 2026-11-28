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

/** How long a failed attempt is remembered before the next call tries again (every caller would otherwise retry and log). */
export const ENSURE_RETRY_MS = 60_000;

/**
 * Makes sure services.json exists, migrating the v1 apps config once per process and directory.
 * A failed attempt is forgotten after a minute so a later call tries again.
 */
export function ensureServicesConfig(): Promise<EnsureResult> {
  const dir = configDir();
  const ensured = (globalForServices.__obsyServicesEnsured ??= new Map());
  let pending = ensured.get(dir);
  if (!pending) {
    const file = servicesFile();
    const attempt = ensureServicesConfigAt({ dir, save: (config) => file.save(config) });
    pending = attempt;
    attempt.catch((error: unknown) => {
      console.error(`[obsy] could not create ${SERVICES_FILE} (retrying in ${ENSURE_RETRY_MS / 1000}s): ${error instanceof Error ? error.message : String(error)}`);
      const forget = setTimeout(() => {
        if (ensured.get(dir) === attempt) ensured.delete(dir);
      }, ENSURE_RETRY_MS);
      forget.unref?.();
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
