import { describe, expect, it } from "vitest";
import type { ServicesConfig } from "../config/types";
import { mapServicesToApps, resolveAppId, resolveAppIdIn } from "./apps";

const config: ServicesConfig = {
  version: 2,
  services: [
    {
      id: "expense-tracker",
      name: "Expense Tracker",
      accent: "violet",
      port: 3000,
      containers: [
        { name: "expense-tracker-worker", role: "worker" },
        { name: "expense-tracker-web", role: "web" },
      ],
      checks: [
        { id: "port", type: "tcp", host: "localhost", port: 3000 },
        { id: "home", type: "http", url: "http://localhost:3000/", timeout: "2s" },
        { id: "other", type: "http", url: "http://localhost:3000/other" },
      ],
    },
    { id: "postgres", name: "Database", checks: [{ id: "port", type: "tcp", host: "localhost", port: 5432 }] },
    {
      id: "jobs",
      name: "Jobs",
      containers: [
        { name: "jobs-a", role: "worker" },
        { name: "jobs-b", role: "worker" },
        { name: "jobs-c", role: "worker" },
        { name: "jobs-sidecar", role: "other" },
      ],
    },
    { id: "obsy", name: "Obsy", port: 3001, containers: [{ name: "obsy-obsy-1", role: "web" }] },
  ],
};

describe("mapServicesToApps", () => {
  it("makes one app per container: the web container gets the service id, others <serviceId>-<role|container>", () => {
    const apps = mapServicesToApps(config);
    expect(apps.map((app) => [app.id, app.name, app.container, app.role, app.serviceId, app.primary])).toEqual([
      ["expense-tracker-worker", "Expense Tracker worker", "expense-tracker-worker", "worker", "expense-tracker", false],
      ["expense-tracker", "Expense Tracker", "expense-tracker-web", "web", "expense-tracker", true],
      // Without a web container, the first one is the main one; repeated roles fall back to the container name.
      ["jobs", "Jobs", "jobs-a", "worker", "jobs", true],
      ["jobs-jobs-b", "Jobs worker", "jobs-b", "worker", "jobs", false],
      ["jobs-jobs-c", "Jobs worker", "jobs-c", "worker", "jobs", false],
      ["jobs-jobs-sidecar", "Jobs (jobs-sidecar)", "jobs-sidecar", "other", "jobs", false],
      ["obsy", "Obsy", "obsy-obsy-1", "web", "obsy", true],
    ]);
  });

  it("gives the port and the first http check to the main container only, and the accent to all", () => {
    const [worker, web] = mapServicesToApps(config);
    expect(web).toMatchObject({ port: 3000, accent: "violet", healthCheck: { id: "home", url: "http://localhost:3000/" } });
    expect(worker).toMatchObject({ accent: "violet" });
    expect(worker.port).toBeUndefined();
    expect(worker.healthCheck).toBeUndefined();
  });

  it("never reuses an id, even when a service is named like another service's container id", () => {
    const apps = mapServicesToApps({
      version: 2,
      services: [
        { id: "a", name: "A", containers: [{ name: "a-web", role: "web" }, { name: "a-worker", role: "worker" }] },
        { id: "a-worker", name: "A worker service", containers: [{ name: "other", role: "web" }] },
      ],
    });
    expect(apps.map((app) => app.id)).toEqual(["a", "a-worker-2", "a-worker"]);
  });

  it("skips services without containers", () => {
    expect(mapServicesToApps({ version: 2, services: [{ id: "x", name: "X", checks: [] }] })).toEqual([]);
  });
});

describe("resolveAppId", () => {
  it("resolves an app id to its service, container and role", async () => {
    expect(await resolveAppId("expense-tracker-worker", async () => config)).toEqual({
      id: "expense-tracker-worker",
      name: "Expense Tracker worker",
      serviceId: "expense-tracker",
      container: "expense-tracker-worker",
      role: "worker",
    });
    expect(resolveAppIdIn(mapServicesToApps(config), "expense-tracker")?.container).toBe("expense-tracker-web");
  });

  it("does not resolve unknown ids or raw container names", async () => {
    expect(await resolveAppId("nope", async () => config)).toBeUndefined();
    expect(await resolveAppId("expense-tracker-web", async () => config)).toBeUndefined();
  });
});
