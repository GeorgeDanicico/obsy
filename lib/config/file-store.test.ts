import fs from "node:fs";
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigValidationError, createConfigFile, sharedConfigFile, writeFileAtomic, type ConfigFile } from "./file-store";
import type { ValidationResult } from "./types";

type Doc = { version: 1; items: string[] };

const validate = (value: unknown): ValidationResult<Doc> => {
  const doc = value as Doc;
  if (typeof value !== "object" || value === null || doc.version !== 1) return { ok: false, errors: ["version: must be 1"] };
  if (!Array.isArray(doc.items) || doc.items.some((item) => typeof item !== "string")) return { ok: false, errors: ["items: must be an array of strings"] };
  return { ok: true, value: doc };
};

let root: string;
let dir: string;
let files: ConfigFile<Doc>[] = [];
let clock = Date.parse("2026-11-27T10:00:00.000Z");

function open(overrides: Partial<Parameters<typeof createConfigFile<Doc>>[0]> = {}) {
  const file = createConfigFile<Doc>({
    fileName: "test.json",
    validate,
    defaultValue: { version: 1, items: [] },
    dir,
    watch: false,
    log: () => {},
    now: () => new Date(clock),
    ...overrides,
  });
  files.push(file);
  return file;
}

const filePath = () => path.join(dir, "test.json");
const doc = (...items: string[]): Doc => ({ version: 1, items });

/** Writes like an editor would, and moves the mtime forward so the change is visible even on coarse clocks. */
async function edit(text: string) {
  await writeFile(filePath(), text);
  const later = new Date(Date.now() + Math.floor(Math.random() * 1000) + 2000);
  await utimes(filePath(), later, later);
}

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "obsy-config-"));
  dir = root;
  clock = Date.parse("2026-11-27T10:00:00.000Z");
});

afterEach(async () => {
  files.forEach((file) => file.close());
  files = [];
  await rm(root, { recursive: true, force: true });
});

describe("createConfigFile", () => {
  it("serves the default while the file is missing", async () => {
    const file = open();
    expect(await file.get()).toEqual(doc());
    expect(file.status()).toEqual({ path: filePath(), loadedAt: null });
  });

  it("creates its directory", async () => {
    dir = path.join(dir, "nested", "obsy");
    const file = open();
    await file.get();
    expect((await stat(dir)).isDirectory()).toBe(true);
  });

  it("loads the file and caches it", async () => {
    await edit(JSON.stringify(doc("a")));
    const file = open();
    const first = await file.get();
    expect(first).toEqual(doc("a"));
    expect(await file.get()).toBe(first);
    expect(Object.isFrozen(first.items)).toBe(true);
    expect(file.status().loadedAt).toBe("2026-11-27T10:00:00.000Z");
  });

  it("reloads after an external edit (mtime check)", async () => {
    await edit(JSON.stringify(doc("a")));
    const file = open();
    expect(await file.get()).toEqual(doc("a"));
    await edit(JSON.stringify(doc("b")));
    expect(await file.get()).toEqual(doc("b"));
  });

  it("reloads after an external edit through the directory watcher, without a get()", async () => {
    await edit(JSON.stringify(doc("a")));
    const file = open({ watch: true, debounceMs: 10 });
    expect(await file.get()).toEqual(doc("a"));
    clock += 60_000;
    await edit(JSON.stringify(doc("watched")));
    await vi.waitFor(() => expect(file.status().loadedAt).toBe("2026-11-27T10:01:00.000Z"), { timeout: 3000 });
    expect(await file.get()).toEqual(doc("watched"));
  });

  it("keeps the last valid value and reports a syntax error with line and column", async () => {
    await edit(JSON.stringify(doc("good")));
    const file = open();
    await file.get();
    clock += 60_000;
    await edit('{\n  "version": 1,\n  "items": [\n}');
    expect(await file.get()).toEqual(doc("good"));
    expect(file.status()).toEqual({
      path: filePath(),
      loadedAt: "2026-11-27T10:00:00.000Z",
      lastError: { message: expect.stringMatching(/^test\.json line 4, column 1: /), errors: [expect.stringMatching(/^line 4, column 1/)], at: "2026-11-27T10:01:00.000Z" },
    });

    await edit(JSON.stringify({ version: 2 }));
    expect(await file.get()).toEqual(doc("good"));
    expect(file.status().lastError?.message).toBe("test.json: version: must be 1");

    await edit(JSON.stringify(doc("fixed")));
    expect(await file.get()).toEqual(doc("fixed"));
    expect(file.status().lastError).toBeUndefined();
  });

  it("serves the default and reports the error when the file was never valid", async () => {
    await edit("nope");
    const file = open();
    expect(await file.get()).toEqual(doc());
    expect(file.status().loadedAt).toBeNull();
    expect(file.status().lastError?.message).toMatch(/^test\.json line 1, column 2/);
  });

  it("keeps the last value when the file is removed", async () => {
    await edit(JSON.stringify(doc("a")));
    const file = open();
    await file.get();
    await rm(filePath());
    expect(await file.get()).toEqual(doc("a"));
    expect(file.status().lastError?.message).toBe("test.json was removed");
  });

  it("shares one load between concurrent callers", async () => {
    await edit(JSON.stringify(doc("a")));
    const validateSpy = vi.fn(validate);
    const file = open({ validate: validateSpy });
    const results = await Promise.all(Array.from({ length: 20 }, () => file.get()));
    expect(validateSpy).toHaveBeenCalledTimes(1);
    expect(new Set(results).size).toBe(1);
    expect(results[0]).toEqual(doc("a"));
  });

  it("rejects an invalid save without touching the file", async () => {
    await edit(JSON.stringify(doc("a")));
    const file = open();
    const error = await file.save({ version: 3 } as unknown as Doc).catch((caught) => caught);
    expect(error).toBeInstanceOf(ConfigValidationError);
    expect(error.errors).toEqual(["version: must be 1"]);
    expect(JSON.parse(await readFile(filePath(), "utf8"))).toEqual(doc("a"));
    expect(fs.existsSync(path.join(dir, "backups"))).toBe(false);
  });

  it("saves atomically with mode 0644 and serves the saved value", async () => {
    const file = open();
    const input = doc("x");
    const saved = await file.save(input);
    expect(saved).toEqual(input);
    expect(Object.isFrozen(input)).toBe(false); // The caller's object is not frozen.
    expect(await readFile(filePath(), "utf8")).toBe(`${JSON.stringify(input, null, 2)}\n`);
    expect((await stat(filePath())).mode & 0o777).toBe(0o644);
    expect(await file.get()).toEqual(input);
    // No temp files left behind, and no backup for a file that did not exist.
    expect((await readdir(dir)).sort()).toEqual(["test.json"]);
  });

  it("replaces the file by rename (new inode), so readers never see a partial write", async () => {
    const file = open();
    await file.save(doc("x"));
    const before = await stat(filePath());
    await file.save(doc("y"));
    expect((await stat(filePath())).ino).not.toBe(before.ino);
  });

  it("removes the temp file when the rename fails", async () => {
    const target = path.join(dir, "occupied");
    fs.mkdirSync(path.join(target, "child"), { recursive: true });
    await expect(writeFileAtomic(target, "{}")).rejects.toThrow();
    expect((await readdir(dir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("backs up the previous file before each save and keeps the newest 10", async () => {
    const file = open();
    await file.save(doc("v0"));
    for (let n = 1; n <= 12; n += 1) {
      clock += 1_000;
      await file.save(doc(`v${n}`));
    }
    const backups = (await readdir(path.join(dir, "backups"))).sort();
    expect(backups).toHaveLength(10);
    expect(backups[0]).toBe("test.2026-11-27T10-00-03.000Z.json");
    expect(backups[9]).toBe("test.2026-11-27T10-00-12.000Z.json");
    // The newest backup holds the version before the last save.
    expect(JSON.parse(await readFile(path.join(dir, "backups", backups[9]), "utf8"))).toEqual(doc("v11"));
    expect(await file.get()).toEqual(doc("v12"));
  });

  it("does not prune other files' backups", async () => {
    await fs.promises.mkdir(path.join(dir, "backups"));
    await writeFile(path.join(dir, "backups", "migration-2026-01-01T00-00-00.000Z.json"), "{}");
    await writeFile(path.join(dir, "backups", "other.2026-01-01T00-00-00.000Z.json"), "{}");
    const file = open({ maxBackups: 1 });
    for (let n = 0; n < 4; n += 1) await file.save(doc(`v${n}`));
    const backups = (await readdir(path.join(dir, "backups"))).sort();
    expect(backups.filter((name) => name.startsWith("test."))).toHaveLength(1);
    expect(backups).toContain("migration-2026-01-01T00-00-00.000Z.json");
    expect(backups).toContain("other.2026-01-01T00-00-00.000Z.json");
  });

  it("serializes concurrent saves: each backs up the previous one, the last call wins", async () => {
    const file = open();
    await file.save(doc("start"));
    // Same clock for all: backup names still differ.
    const saves = Array.from({ length: 5 }, (_, n) => file.save(doc(`s${n}`)));
    expect((await Promise.all(saves)).map((value) => value.items[0])).toEqual(["s0", "s1", "s2", "s3", "s4"]);
    expect(await file.get()).toEqual(doc("s4"));
    const dirBackups = path.join(dir, "backups");
    const names = (await readdir(dirBackups)).sort();
    expect(names).toHaveLength(5);
    const contents = await Promise.all(names.map(async (name) => JSON.parse(await readFile(path.join(dirBackups, name), "utf8")).items[0]));
    expect(contents).toEqual(["start", "s0", "s1", "s2", "s3"]);
  });

  it("a failed save does not block the next one", async () => {
    const file = open();
    const bad = file.save({ version: 9 } as unknown as Doc);
    const good = file.save(doc("ok"));
    await expect(bad).rejects.toBeInstanceOf(ConfigValidationError);
    await expect(good).resolves.toEqual(doc("ok"));
  });

  it("a load racing a save does not bring back the old value", async () => {
    await edit(JSON.stringify(doc("old")));
    const file = open();
    const loading = file.get();
    const saving = file.save(doc("new"));
    await Promise.all([loading, saving]);
    expect(await file.get()).toEqual(doc("new"));
  });
});

describe("sharedConfigFile", () => {
  it("returns one instance per path across calls", () => {
    const options = { fileName: "shared.json", validate, defaultValue: doc(), dir, watch: false };
    const a = sharedConfigFile(options);
    const b = sharedConfigFile({ ...options });
    expect(a).toBe(b);
    expect(sharedConfigFile({ ...options, fileName: "other.json" })).not.toBe(a);
    a.close();
  });
});
