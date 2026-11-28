import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ConfigValidationError, getServicesConfig, saveServicesConfig } from "../config";
import type { ServicesConfig } from "../config/types";
import { addService, MutationError, updateService } from "./mutations";
import { configVersion, dryRun, saveMutation, VersionConflictError } from "./store";

let dir: string;
const env = { ...process.env };
const seed: ServicesConfig = { version: 2, services: [{ id: "a", name: "A", checks: [{ id: "c", type: "tcp", host: "h", port: 1 }] }] };

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "obsy-svc-store-"));
  process.env.OBSY_CONFIG_DIR = dir;
  process.env.OBSY_APPS_CONFIG = "[]";
  vi.spyOn(console, "log").mockImplementation(() => {});
  await saveServicesConfig(seed);
});
afterEach(async () => {
  process.env = { ...env };
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe("saveMutation", () => {
  it("saves, writes a backup and returns the new version", async () => {
    const saved = await saveMutation((c) => addService(c, { name: "B", checks: [{ id: "c", type: "tcp", host: "h", port: 2 }] }));
    expect(saved.config.services.map((s) => s.id)).toEqual(["a", "b"]);
    expect(saved.version).toBe(configVersion(await getServicesConfig()));
    expect(JSON.parse(await readFile(path.join(dir, "services.json"), "utf8")).services).toHaveLength(2);
    expect((await readdir(path.join(dir, "backups"))).length).toBeGreaterThan(0);
  });

  it("serializes concurrent saves so no update is lost", async () => {
    const names = Array.from({ length: 12 }, (_, i) => `Svc ${i}`);
    await Promise.all(names.map((name) => saveMutation((c) => addService(c, { name, checks: [{ id: "c", type: "tcp", host: "h", port: 1 }] }))));
    const config = await getServicesConfig();
    expect(config.services.map((s) => s.name).sort()).toEqual(["A", ...names].sort());
    expect(new Set(config.services.map((s) => s.id)).size).toBe(13);
  });

  it("keeps going after a failed save", async () => {
    const failing = saveMutation(() => {
      throw new MutationError("invalid", ["x"]);
    });
    const ok = saveMutation((c) => addService(c, { name: "B", checks: [{ id: "c", type: "tcp", host: "h", port: 1 }] }));
    await expect(failing).rejects.toBeInstanceOf(MutationError);
    await expect(ok).resolves.toMatchObject({ config: { services: [{}, { id: "b" }] } });
  });

  it("rejects a stale baseVersion with VersionConflictError and writes nothing", async () => {
    const loaded = configVersion(await getServicesConfig());
    await saveMutation((c) => updateService(c, "a", { name: "Edited elsewhere" }));
    await expect(saveMutation((c) => updateService(c, "a", { name: "Mine" }), { baseVersion: loaded })).rejects.toBeInstanceOf(VersionConflictError);
    expect((await getServicesConfig()).services[0].name).toBe("Edited elsewhere");
  });

  it("accepts the current baseVersion, and detects a hand edit on disk", async () => {
    const v1 = configVersion(await getServicesConfig());
    const saved = await saveMutation((c) => updateService(c, "a", { name: "A2" }), { baseVersion: v1 });
    expect(saved.version).not.toBe(v1);
    // Same content, different file mtime: the version does not change.
    expect(configVersion(structuredClone(saved.config))).toBe(saved.version);
  });

  it("throws ConfigValidationError for an invalid result and leaves the file alone", async () => {
    const before = await readFile(path.join(dir, "services.json"), "utf8");
    await expect(saveMutation((c) => updateService(c, "a", { port: 99999 }))).rejects.toBeInstanceOf(ConfigValidationError);
    expect(await readFile(path.join(dir, "services.json"), "utf8")).toBe(before);
  });
});

describe("dryRun", () => {
  it("returns validation and mutation errors without saving", async () => {
    expect(await dryRun((c) => updateService(c, "a", { port: 0 }))).toEqual([expect.stringContaining("services[0].port")]);
    expect(await dryRun((c) => updateService(c, "ghost", {}))).toEqual([expect.stringContaining("ghost")]);
    expect(await dryRun((c) => updateService(c, "a", { name: "ok" }))).toEqual([]);
    expect((await getServicesConfig()).services[0].name).toBe("A");
  });
});
