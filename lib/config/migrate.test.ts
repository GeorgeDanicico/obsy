import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createConfigFile } from "./file-store";
import { ensureServicesConfigAt, migrateV1, readV1Apps } from "./migrate";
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

  it("keeps entries whose existence is unknown (Docker unreachable)", () => {
    const { config, report } = migrateV1(vpsApps, { containerExists: () => undefined });
    expect(config.services.map((service) => service.id)).toEqual(["expense-tracker", "investment", "skoda-api", "skoda-gateway", "codex-telegram-bridge", "obsy"]);
    expect(report.dropped).toEqual([]);
    expect(report.merged).toEqual(["expense-tracker-worker"]);
    expect(config.services[1].checks).toEqual([{ id: "health", type: "http", url: "http://host.docker.internal:8080/health" }]);
    expect(validateServicesConfig(config).ok).toBe(true);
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
    await expect(ensureServicesConfigAt({ dir, save: file.save, env: { OBSY_APPS_CONFIG_PATH: broken }, log: () => {} })).rejects.toThrow();
    await expect(readFile(path.join(dir, "services.json"), "utf8")).rejects.toThrow(/ENOENT/);
  });

  it("migrates once, writes services.json and a report", async () => {
    const appsPath = path.join(dir, "apps.json");
    await writeFile(appsPath, JSON.stringify(vpsApps));
    const file = createConfigFile({ fileName: "services.json", validate: validateServicesConfig, defaultValue: { version: 2 as const, services: [] }, dir, watch: false });
    const log = vi.fn();
    const containerExists = vi.fn(async (name: string) => running.has(name));
    const options = { dir, save: file.save, env: { OBSY_APPS_CONFIG_PATH: appsPath }, containerExists, log, now: () => new Date("2026-11-27T10:00:00.000Z") };

    const result = await ensureServicesConfigAt(options);
    expect(result).toMatchObject({ created: true, source: appsPath, report: { migrated: ["expense-tracker", "obsy"], dropped: ["investment", "skoda-api", "skoda-gateway", "codex-telegram-bridge"] } });
    expect(containerExists).toHaveBeenCalledTimes(7);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toMatch(/migrated .*: 2 services \(expense-tracker, obsy\), merged expense-tracker-worker, dropped investment/);

    const written = JSON.parse(await readFile(path.join(dir, "services.json"), "utf8"));
    expect(written.services.map((service: { id: string }) => service.id)).toEqual(["expense-tracker", "obsy"]);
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
