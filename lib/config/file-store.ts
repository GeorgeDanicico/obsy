// A JSON config file in the config directory: cached, validated, reloaded on change, saved atomically
// with backups. Used for services.json now and alerts.json later.

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { chmod, copyFile, mkdir, open, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";

import { backupsDir, configDir } from "./dir";
import { parseJson } from "./json";
import type { ValidationResult } from "./types";

export const MAX_BACKUPS = 10;
const FILE_MODE = 0o644;

export type ConfigFileError = {
  /** One line, ready to show: `services.json line 12, column 5: …` or `services.json: services[0].id: …`. */
  message: string;
  /** Every problem found (validation can report several). */
  errors: string[];
  /** ISO timestamp of when the problem was seen. */
  at: string;
};

export type ConfigFileStatus = {
  path: string;
  /** ISO timestamp of when the value being served was loaded or saved; null while it is the default. */
  loadedAt: string | null;
  /** Set while the file on disk is invalid (the last valid value is still served). */
  lastError?: ConfigFileError;
};

export type ConfigFileOptions<T> = {
  /** e.g. "services.json". */
  fileName: string;
  /** Checks a parsed value; returning `ok: false` keeps the last valid value. */
  validate: (value: unknown) => ValidationResult<T>;
  /** Served while the file does not exist (or has never been valid). */
  defaultValue: T | (() => T);
  /** Defaults to `configDir()`. */
  dir?: string;
  /** Watch the directory for changes (default true). The mtime check on `get()` works either way. */
  watch?: boolean;
  debounceMs?: number;
  maxBackups?: number;
  now?: () => Date;
  log?: (message: string) => void;
};

export type ConfigFile<T> = {
  readonly path: string;
  /** The current value: cached, re-checked against the file's mtime on each call. Frozen: clone it before editing. */
  get(): Promise<T>;
  /** Validates, backs up the current file, then writes atomically. Throws `ConfigValidationError` when invalid. Saves run one at a time. */
  save(next: T): Promise<T>;
  status(): ConfigFileStatus;
  /** Stops watching (tests, shutdown). `get()` keeps working through the mtime check. */
  close(): void;
};

export class ConfigValidationError extends Error {
  constructor(readonly fileName: string, readonly errors: string[]) {
    super(`${fileName}: ${errors.join("; ")}`);
    this.name = "ConfigValidationError";
  }
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

const isMissing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";
const fingerprintOf = (stats: fs.Stats) => `${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
/** `2026-11-27T10:00:00.000Z` → `2026-11-27T10-00-00.000Z` (no colons in file names). */
const fileTimestamp = (date: Date) => date.toISOString().replace(/:/g, "-");
const BACKUP_STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z$/;

/** Writes `text` to a temp file in the same directory, fsyncs it, then renames it over `filePath` (mode 0644). */
export async function writeFileAtomic(filePath: string, text: string): Promise<void> {
  const temp = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    const handle = await open(temp, "w", FILE_MODE);
    try {
      await handle.writeFile(text, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(temp, FILE_MODE); // open()'s mode is reduced by the umask.
    await rename(temp, filePath);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

export function createConfigFile<T>(options: ConfigFileOptions<T>): ConfigFile<T> {
  const dir = options.dir ?? configDir();
  const filePath = path.join(dir, options.fileName);
  const baseName = path.parse(options.fileName).name;
  const backups = backupsDir(dir);
  const now = options.now ?? (() => new Date());
  const log = options.log ?? ((message: string) => console.warn(`[obsy] ${message}`));
  const maxBackups = options.maxBackups ?? MAX_BACKUPS;
  const debounceMs = options.debounceMs ?? 150;
  const defaultValue = () => deepFreeze(typeof options.defaultValue === "function" ? (options.defaultValue as () => T)() : structuredClone(options.defaultValue));

  let value: T = defaultValue();
  let loadedAt: string | null = null;
  let lastError: ConfigFileError | undefined;
  /** Identity of the file the cache reflects: a stat fingerprint, "missing", or null (never looked). */
  let fingerprint: string | null = null;
  /** Bumped by saves so a load that read the file before a save cannot overwrite the saved value. */
  let generation = 0;
  let dirty = false;
  let loading: Promise<void> | null = null;
  let saving: Promise<unknown> = Promise.resolve();
  let lastBackupMs = 0;
  let dirReady = false;
  let watcher: fs.FSWatcher | null = null;
  let watchStarted = false;
  let debounce: ReturnType<typeof setTimeout> | null = null;

  async function ensureDir() {
    if (dirReady) return;
    await mkdir(dir, { recursive: true });
    dirReady = true;
  }

  function startWatching() {
    if (watchStarted || options.watch === false) return;
    watchStarted = true;
    try {
      watcher = fs.watch(dir, { persistent: false }, (_event, changed) => {
        if (changed && changed.toString() !== options.fileName) return;
        if (debounce) clearTimeout(debounce);
        debounce = setTimeout(() => {
          debounce = null;
          dirty = true;
          refresh().catch(() => {});
        }, debounceMs);
        debounce.unref?.();
      });
      watcher.on("error", () => {
        watcher?.close();
        watcher = null;
      });
    } catch {
      watcher = null; // Unsupported here (some bind mounts); the mtime check still works.
    }
  }

  function setError(errors: string[], message: string) {
    if (lastError?.message !== message) log(`${message} — keeping the last valid ${options.fileName}`);
    lastError = { message, errors, at: now().toISOString() };
  }

  async function loadOnce() {
    const force = dirty;
    dirty = false;
    const startedAt = generation;

    let stats: fs.Stats;
    try {
      stats = await stat(filePath);
    } catch (error) {
      if (!isMissing(error)) throw error;
      if (startedAt !== generation || fingerprint === "missing") return;
      fingerprint = "missing";
      if (loadedAt === null) lastError = undefined; // Never loaded: the default is the right value.
      else setError([`${options.fileName} was removed`], `${options.fileName} was removed`);
      return;
    }
    const nextFingerprint = fingerprintOf(stats);
    if (!force && nextFingerprint === fingerprint) return;

    let text: string;
    try {
      text = await readFile(filePath, "utf8");
    } catch (error) {
      if (isMissing(error)) {
        dirty = true; // Replaced between stat and read: look again.
        return;
      }
      throw error;
    }
    if (startedAt !== generation) return;
    fingerprint = nextFingerprint;

    const parsed = parseJson(text);
    if (!parsed.ok) {
      const detail = `line ${parsed.line}, column ${parsed.column}: ${parsed.error}`;
      setError([detail], `${options.fileName} ${detail}`);
      return;
    }
    const result = options.validate(parsed.value);
    if (!result.ok) {
      setError(result.errors, `${options.fileName}: ${result.errors[0]}${result.errors.length > 1 ? ` (and ${result.errors.length - 1} more)` : ""}`);
      return;
    }
    value = deepFreeze(result.value);
    loadedAt = now().toISOString();
    lastError = undefined;
  }

  /** One load at a time; callers that arrive meanwhile share it. Loops while a change was signalled mid-load. */
  function refresh(): Promise<void> {
    if (!loading) {
      loading = (async () => {
        try {
          do {
            try {
              await loadOnce();
            } catch (error) {
              const reason = error instanceof Error ? error.message : String(error);
              setError([reason], `${options.fileName}: cannot be read (${reason})`);
            }
          } while (dirty);
        } finally {
          loading = null;
        }
      })();
    }
    return loading;
  }

  async function backupCurrent() {
    try {
      await stat(filePath);
    } catch (error) {
      if (isMissing(error)) return; // Nothing to back up yet.
      throw error;
    }
    await mkdir(backups, { recursive: true });
    // Saves are serialized, so a strictly increasing stamp keeps names unique and sortable.
    const stampMs = Math.max(now().getTime(), lastBackupMs + 1);
    lastBackupMs = stampMs;
    const target = path.join(backups, `${baseName}.${fileTimestamp(new Date(stampMs))}.json`);
    try {
      await copyFile(filePath, target);
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    const prefix = `${baseName}.`;
    const ours = (await readdir(backups))
      .filter((name) => name.startsWith(prefix) && name.endsWith(".json") && BACKUP_STAMP.test(name.slice(prefix.length, -".json".length)))
      .sort()
      .reverse();
    await Promise.all(ours.slice(maxBackups).map((name) => unlink(path.join(backups, name)).catch(() => {})));
  }

  async function doSave(next: T): Promise<T> {
    generation += 1;
    await ensureDir();
    await backupCurrent();
    await writeFileAtomic(filePath, `${JSON.stringify(next, null, 2)}\n`);
    const stats = await stat(filePath);
    fingerprint = fingerprintOf(stats);
    value = deepFreeze(next);
    loadedAt = now().toISOString();
    lastError = undefined;
    generation += 1;
    return value;
  }

  return {
    path: filePath,

    async get() {
      await ensureDir();
      startWatching();
      await refresh();
      return value;
    },

    save(next: T) {
      const result = options.validate(structuredClone(next));
      if (!result.ok) return Promise.reject(new ConfigValidationError(options.fileName, result.errors));
      const run = saving.then(() => doSave(result.value));
      saving = run.catch(() => {});
      return run;
    },

    status() {
      return { path: filePath, loadedAt, ...(lastError ? { lastError } : {}) };
    },

    close() {
      if (debounce) clearTimeout(debounce);
      debounce = null;
      watcher?.close();
      watcher = null;
    },
  };
}

type Registry = Map<string, ConfigFile<unknown>>;
const globalForConfig = globalThis as typeof globalThis & { __obsyConfigFiles?: Registry };

/** One `ConfigFile` per path per process, kept on `globalThis` so Next.js module reloads reuse it. */
export function sharedConfigFile<T>(options: ConfigFileOptions<T>): ConfigFile<T> {
  const registry = (globalForConfig.__obsyConfigFiles ??= new Map());
  const key = path.join(options.dir ?? configDir(), options.fileName);
  let file = registry.get(key) as ConfigFile<T> | undefined;
  if (!file) {
    file = createConfigFile(options);
    registry.set(key, file as ConfigFile<unknown>);
  }
  return file;
}
