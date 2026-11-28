import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inspectOutput, OBSY_ID } from "../docker-discovery.fixtures";
import { containerNetworkFromInspect, selfNetworks, type InspectRow, type NetworkContext } from "../docker-network";
import { createConfigFile } from "./file-store";
import { ensureServicesConfigAt, migrateV1, readV1Apps, UNREACHABLE_HEALTH_WARNING } from "./migrate";
import { validateServicesConfig } from "./validate";

/** /etc/obsy/apps.json from the VPS (2026-11-27). */
const vpsApps = [
  { id: "expense-tracker", name: "Expense Tracker", container: "expense-tracker-web", port: 3000, healthUrl: "http://host.docker.internal:3000/", accent: "violet" },
  { id: "expense-tracker-worker", name: "Expense Tracker worker", container: "expense-tracker-worker", accent: "yellow" },
  { id: "investment", name: "Investment", container: "investment", port: 8080, healthUrl: "http://host.docker.internal:8080/health", accent: "orange" },
  { id: "skoda-api", name: "Skoda API", container: "api-skoda", port: 8090, accent: "green" },
  { id: "skoda-gateway", name: "Skoda Gateway", container: "codex-telegram-bridge-skoda-api-client-1", port: 8091, accent: "blue" },
  { id: "codex-telegram-bridge", name: "Codex Telegram Bridge", container: "codex-telegram-bridge-codex-telegram-bridge-1", accent: "orange" },
  { id: "obsy", name: "Obsy", container: "obsy-obsy-1", port: 3001, accent: "violet" },
];
const running = new Set(["expense-tracker-web", "expense-tracker-worker", "obsy-obsy-1"]);
const vpsDocker = (name: string) => running.has(name);

/** `docker inspect` shapes of the VPS (lib/docker-discovery.fixtures.ts): Obsy, expense-tracker-* on expense-network, llm-wiki apart. */
const rows = JSON.parse(inspectOutput) as InspectRow[];
const containers = new Map(rows.map((row) => containerNetworkFromInspect(row)).map((c) => [c.name, c]));
const obsyRow = rows.find((row) => row.Id === OBSY_ID);
const vpsNetwork: NetworkContext = { self: selfNetworks(obsyRow, { hint: OBSY_ID.slice(0, 12), inContainer: true }), containers };

describe("migrateV1", () => {
  it("migrates the VPS config: merges the worker, drops missing containers", () => {
    const { config, report } = migrateV1(vpsApps, { containerExists: vpsDocker });
    expect(config).toEqual({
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
          checks: [{ id: "health", type: "http", url: "http://host.docker.internal:3000/" }],
        },
        { id: "obsy", name: "Obsy", accent: "violet", port: 3001, containers: [{ name: "obsy-obsy-1", role: "web" }] },
      ],
    });
    expect(report).toEqual({
      migrated: ["expense-tracker", "obsy"],
      merged: ["expense-tracker-worker"],
      dropped: ["investment", "skoda-api", "skoda-gateway", "codex-telegram-bridge"],
      warnings: [],
    });
    expect(validateServicesConfig(config).ok).toBe(true);
  });

  it("rewrites a loopback-published health URL to the container name on Obsy's network", () => {
    const { config, report } = migrateV1(vpsApps, { containerExists: vpsDocker, network: vpsNetwork });
    expect(config.services[0].checks).toEqual([{ id: "health", type: "http", url: "http://expense-tracker-web:3000/" }]);
    expect(config.services.map((service) => service.id)).toEqual(["expense-tracker", "obsy"]);
    expect(report.dropped).toEqual(["investment", "skoda-api", "skoda-gateway", "codex-telegram-bridge"]);
    expect(report.warnings).toEqual(["expense-tracker: healthUrl http://host.docker.internal:3000/ rewritten to http://expense-tracker-web:3000/ (shared Docker network expense-network)"]);
    expect(validateServicesConfig(config).ok).toBe(true);
  });

  it("keeps path and query, and leaves URLs alone that are not on the host or not the container's port", () => {
    const apps = [
      { id: "a", name: "A", container: "expense-tracker-web", healthUrl: "http://localhost:3000/api/health?deep=1" },
      { id: "b", name: "B", container: "expense-tracker-worker", healthUrl: "http://host.docker.internal:3000/" },
      { id: "c", name: "C", container: "shop-web-1", healthUrl: "https://shop.example/health" },
    ];
    const { config } = migrateV1(apps, { network: vpsNetwork });
    expect(config.services.flatMap((service) => service.checks ?? []).map((check) => (check.type === "http" ? check.url : ""))).toEqual([
      "http://expense-tracker-web:3000/api/health?deep=1",
      // The worker publishes nothing: host port 3000 is not its port, so the URL is kept as written.
      "http://host.docker.internal:3000/",
      "https://shop.example/health",
    ]);
  });

  it("drops the check of a port Obsy cannot reach (loopback-only, other network) and says why", () => {
    const { config, report } = migrateV1([{ id: "wiki", name: "Wiki", container: "llm-wiki-study-1", port: 3002, healthUrl: "http://host.docker.internal:3002/api/health" }], { network: vpsNetwork });
    expect(config.services).toEqual([{ id: "wiki", name: "Wiki", port: 3002, containers: [{ name: "llm-wiki-study-1", role: "web" }] }]);
    expect(report.warnings).toHaveLength(1);
    expect(report.warnings[0]).toContain(`wiki: ${UNREACHABLE_HEALTH_WARNING}`);
    expect(report.warnings[0]).toMatch(/3002.*loopback/);
  });

  it("uses 127.0.0.1 when Obsy runs on the host, and keeps URLs when its networks are unknown", () => {
    const app = [{ id: "wiki", name: "Wiki", container: "llm-wiki-study-1", healthUrl: "http://host.docker.internal:3002/api/health" }];
    expect(migrateV1(app, { network: { self: { kind: "host" }, containers } }).config.services[0].checks).toEqual([{ id: "health", type: "http", url: "http://127.0.0.1:3002/api/health" }]);
    expect(migrateV1(app, { network: { self: { kind: "unknown" }, containers } }).config.services[0].checks).toEqual([{ id: "health", type: "http", url: "http://host.docker.internal:3002/api/health" }]);
    expect(migrateV1(app, { network: null }).config.services[0].checks).toEqual([{ id: "health", type: "http", url: "http://host.docker.internal:3002/api/health" }]);
  });

  it("keeps entries whose existence is unknown (Docker unreachable)", () => {
    const { config, report } = migrateV1(vpsApps, { containerExists: () => undefined });
    expect(config.services.map((service) => service.id)).toEqual(["expense-tracker", "investment", "skoda-api", "skoda-gateway", "codex-telegram-bridge", "obsy"]);
    expect(report.dropped).toEqual([]);
    expect(report.merged).toEqual(["expense-tracker-worker"]);
    expect(config.services[1].checks).toEqual([{ id: "health", type: "http", url: "http://host.docker.internal:8080/health" }]);
    expect(validateServicesConfig(config).ok).toBe(true);
    // With the network known, a container Docker did not report (investment) keeps its URL as written.
    const withNetwork = migrateV1(vpsApps, { containerExists: () => undefined, network: vpsNetwork });
    expect(withNetwork.config.services[1].checks).toEqual([{ id: "health", type: "http", url: "http://host.docker.internal:8080/health" }]);
    expect(withNetwork.config.services[0].checks).toEqual([{ id: "health", type: "http", url: "http://expense-tracker-web:3000/" }]);
  });

  it("keeps everything when no containerExists is given", () => {
    expect(migrateV1(vpsApps).report.dropped).toEqual([]);
  });

  it("merges a worker by container prefix even when ids differ", () => {
    const { config, report } = migrateV1([
      { id: "shop", name: "Shop", container: "shop-web" },
      { id: "jobs", name: "Jobs", container: "shop-worker", healthUrl: "http://localhost:9/health" },
    ]);
    expect(report.merged).toEqual(["jobs"]);
    expect(config.services).toEqual([
      {
        id: "shop",
        name: "Shop",
        containers: [
          { name: "shop-web", role: "web" },
          { name: "shop-worker", role: "worker" },
        ],
        checks: [{ id: "worker-health", type: "http", url: "http://localhost:9/health" }],
      },
    ]);
  });

  it("keeps a worker as its own service (role worker) when it has no parent, or its parent was dropped", () => {
    const alone = migrateV1([{ id: "mailer-worker", name: "Mailer", container: "mailer-worker" }]);
    expect(alone.config.services).toEqual([{ id: "mailer-worker", name: "Mailer", containers: [{ name: "mailer-worker", role: "worker" }] }]);

    const orphan = migrateV1(vpsApps.slice(0, 2), { containerExists: (name) => name !== "expense-tracker-web" });
    expect(orphan.report).toMatchObject({ migrated: ["expense-tracker-worker"], merged: [], dropped: ["expense-tracker"] });
    expect(orphan.config.services[0].containers).toEqual([{ name: "expense-tracker-worker", role: "worker" }]);
  });

  it("sanitizes ids, skips unusable entries and duplicate containers", () => {
    const { config, report } = migrateV1([
      { id: "My App", name: "My App", container: "my-app" },
      { id: "my-app", name: "Clash", container: "other" },
      { id: "nocontainer", name: "No container" },
      { id: "dup", name: "Dup", container: "my-app" },
      { id: "bad-url", name: "Bad", container: "bad", healthUrl: "file:///etc/passwd", port: 0, accent: "Not A Color" },
      "garbage",
    ]);
    expect(config.services.map((service) => service.id)).toEqual(["my-app", "my-app-2", "bad-url"]);
    expect(config.services[2]).toEqual({ id: "bad-url", name: "Bad", containers: [{ name: "bad", role: "web" }] });
    expect(report.dropped).toEqual(["nocontainer", "dup", "#5"]);
    expect(report.warnings).toEqual(expect.arrayContaining([expect.stringContaining('id renamed to "my-app"'), expect.stringContaining("healthUrl")]));
    expect(validateServicesConfig(config).ok).toBe(true);
  });

  it("returns an empty config for a non-array", () => {
    expect(migrateV1({ apps: [] })).toEqual({ config: { version: 2, services: [] }, report: { migrated: [], merged: [], dropped: [], warnings: [] } });
  });
});

describe("readV1Apps and ensureServicesConfigAt", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "obsy-migrate-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("prefers inline OBSY_APPS_CONFIG, then the file", async () => {
    const file = path.join(dir, "apps.json");
    await writeFile(file, JSON.stringify([{ id: "a", name: "A", container: "aa" }]));
    expect(await readV1Apps({ OBSY_APPS_CONFIG: '[{"id":"b"}]', OBSY_APPS_CONFIG_PATH: file })).toEqual({ apps: [{ id: "b" }], source: "OBSY_APPS_CONFIG" });
    expect(await readV1Apps({ OBSY_APPS_CONFIG: "not json", OBSY_APPS_CONFIG_PATH: file })).toEqual({ apps: [{ id: "a", name: "A", container: "aa" }], source: file });
    expect(await readV1Apps({ OBSY_APPS_CONFIG_PATH: path.join(dir, "missing.json") })).toBeNull();
  });

  it("treats a missing apps file or a directory in its place as nothing to migrate", async () => {
    expect(await readV1Apps({ OBSY_APPS_CONFIG_PATH: dir })).toBeNull();
  });

  it("fails, rather than migrating nothing, when the apps file exists but cannot be read or parsed", async () => {
    const broken = path.join(dir, "broken.json");
    await writeFile(broken, '[{"id": "a", "container": "aa"},]');
    await expect(readV1Apps({ OBSY_APPS_CONFIG_PATH: broken })).rejects.toThrow(/broken\.json/);
    const notList = path.join(dir, "object.json");
    await writeFile(notList, '{"apps": []}');
    await expect(readV1Apps({ OBSY_APPS_CONFIG_PATH: notList })).rejects.toThrow(/array/);
    const locked = path.join(dir, "locked.json");
    await writeFile(locked, "[]");
    await chmod(locked, 0o000);
    await expect(readV1Apps({ OBSY_APPS_CONFIG_PATH: locked })).rejects.toThrow(/EACCES|permission/i);

    // services.json is not created, so the next start (with the file fixed) still migrates.
    const file = createConfigFile({ fileName: "services.json", validate: validateServicesConfig, defaultValue: { version: 2 as const, services: [] }, dir, watch: false });
    await expect(ensureServicesConfigAt({ dir, save: file.save, env: { OBSY_APPS_CONFIG_PATH: broken }, inspectNetwork: async () => null, log: () => {} })).rejects.toThrow();
    await expect(readFile(path.join(dir, "services.json"), "utf8")).rejects.toThrow(/ENOENT/);
  });

  it("migrates once, writes services.json and a report", async () => {
    const appsPath = path.join(dir, "apps.json");
    await writeFile(appsPath, JSON.stringify(vpsApps));
    const file = createConfigFile({ fileName: "services.json", validate: validateServicesConfig, defaultValue: { version: 2 as const, services: [] }, dir, watch: false });
    const log = vi.fn();
    const containerExists = vi.fn(async (name: string) => running.has(name));
    const inspectNetwork = vi.fn(async () => vpsNetwork);
    const options = { dir, save: file.save, env: { OBSY_APPS_CONFIG_PATH: appsPath }, containerExists, inspectNetwork, log, now: () => new Date("2026-11-27T10:00:00.000Z") };

    const result = await ensureServicesConfigAt(options);
    expect(result).toMatchObject({ created: true, source: appsPath, report: { migrated: ["expense-tracker", "obsy"], dropped: ["investment", "skoda-api", "skoda-gateway", "codex-telegram-bridge"] } });
    expect(containerExists).toHaveBeenCalledTimes(7);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toMatch(/migrated .*: 2 services \(expense-tracker, obsy\), merged expense-tracker-worker, dropped investment/);

    const written = JSON.parse(await readFile(path.join(dir, "services.json"), "utf8"));
    expect(written.services.map((service: { id: string }) => service.id)).toEqual(["expense-tracker", "obsy"]);
    expect(written.services[0].checks).toEqual([{ id: "health", type: "http", url: "http://expense-tracker-web:3000/" }]);
    expect(inspectNetwork).toHaveBeenCalledTimes(1);
    const report = JSON.parse(await readFile(path.join(dir, "backups", "migration-2026-11-27T10-00-00.000Z.json"), "utf8"));
    expect(report).toMatchObject({ source: appsPath, merged: ["expense-tracker-worker"] });

    expect(await ensureServicesConfigAt(options)).toEqual({ created: false });
    expect(containerExists).toHaveBeenCalledTimes(7);
  });

  it("writes an empty config when there is nothing to migrate", async () => {
    const file = createConfigFile({ fileName: "services.json", validate: validateServicesConfig, defaultValue: { version: 2 as const, services: [] }, dir, watch: false });
    const result = await ensureServicesConfigAt({ dir, save: file.save, env: { OBSY_APPS_CONFIG_PATH: path.join(dir, "none.json") }, log: () => {} });
    expect(result).toMatchObject({ created: true, source: null });
    expect(JSON.parse(await readFile(path.join(dir, "services.json"), "utf8"))).toEqual({ version: 2, services: [] });
    expect((await readdir(path.join(dir, "backups"))).filter((name) => name.startsWith("migration-"))).toHaveLength(1);
  });
});
