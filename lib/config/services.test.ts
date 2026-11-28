import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigValidationError } from "./file-store";
import { findService, flattenContainers, getServicesConfig, getServicesConfigStatus, listMonitoredContainers, saveServicesConfig } from "./services";
import type { ServicesConfig } from "./types";

const config: ServicesConfig = {
  version: 2,
  services: [
    {
      id: "expense-tracker",
      name: "Expense Tracker",
      accent: "violet",
      port: 3000,
      containers: [
        { name: "expense-tracker-web", role: "web" },
        { name: "expense-tracker-worker", role: "worker" },
      ],
    },
    { id: "postgres", name: "Database", checks: [{ id: "port", type: "tcp", host: "localhost", port: 5432 }] },
    { id: "obsy", name: "Obsy", containers: [{ name: "obsy-obsy-1", role: "web" }] },
  ],
};

let dir: string;
const env = { ...process.env };

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "obsy-services-"));
  process.env.OBSY_CONFIG_DIR = dir;
  process.env.OBSY_APPS_CONFIG = "[]";
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(async () => {
  process.env = { ...env };
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe("services config", () => {
  it("creates an empty services.json on first use when there is nothing to migrate", async () => {
    expect(await getServicesConfig()).toEqual({ version: 2, services: [] });
    expect(JSON.parse(await readFile(path.join(dir, "services.json"), "utf8"))).toEqual({ version: 2, services: [] });
    expect(getServicesConfigStatus()).toMatchObject({ path: path.join(dir, "services.json") });
  });

  it("reads an existing services.json, flattens containers and finds services", async () => {
    await writeFile(path.join(dir, "services.json"), JSON.stringify(config));
    expect(await getServicesConfig()).toEqual(config);
    expect(await listMonitoredContainers()).toEqual([
      { serviceId: "expense-tracker", serviceName: "Expense Tracker", accent: "violet", port: 3000, container: "expense-tracker-web", role: "web" },
      { serviceId: "expense-tracker", serviceName: "Expense Tracker", accent: "violet", port: 3000, container: "expense-tracker-worker", role: "worker" },
      { serviceId: "obsy", serviceName: "Obsy", container: "obsy-obsy-1", role: "web" },
    ]);
    expect((await findService("postgres"))?.name).toBe("Database");
    expect(await findService("nope")).toBeUndefined();
    expect(flattenContainers({ version: 2, services: [] })).toEqual([]);
  });

  it("saves a valid config and rejects an invalid one", async () => {
    await getServicesConfig();
    await saveServicesConfig(config);
    expect((await getServicesConfig()).services).toHaveLength(3);
    const invalid = structuredClone(config);
    invalid.services[2].containers![0].name = "expense-tracker-web";
    await expect(saveServicesConfig(invalid)).rejects.toBeInstanceOf(ConfigValidationError);
    expect((await getServicesConfig()).services[2].containers![0].name).toBe("obsy-obsy-1");
  });
});

describe("ensureServicesConfig retries", () => {
  it("retries a failed migration at most once a minute, then creates services.json once the v1 file is fixed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      delete process.env.OBSY_APPS_CONFIG;
      const apps = path.join(dir, "apps.json");
      process.env.OBSY_APPS_CONFIG_PATH = apps;
      await writeFile(apps, "[{,}]");
      for (let i = 0; i < 5; i++) await getServicesConfig();
      expect(errors).toHaveBeenCalledTimes(1);
      await expect(readFile(path.join(dir, "services.json"), "utf8")).rejects.toThrow(/ENOENT/);

      await writeFile(apps, "[]");
      await vi.advanceTimersByTimeAsync(60_000);
      await getServicesConfig();
      expect(JSON.parse(await readFile(path.join(dir, "services.json"), "utf8"))).toEqual({ version: 2, services: [] });
      expect(errors).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
