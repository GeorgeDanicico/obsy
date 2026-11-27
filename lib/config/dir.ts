import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const created = new Set<string>();

/**
 * The directory that holds services.json, alerts.json, secrets.env, obsy.db and backups/.
 * `OBSY_CONFIG_DIR` (`/config` in the container), else `~/.config/obsy`. Created when missing.
 */
export function configDir(options: { create?: boolean } = {}): string {
  const dir = path.resolve(/* turbopackIgnore: true */ process.env.OBSY_CONFIG_DIR || path.join(os.homedir(), ".config", "obsy"));
  if (options.create !== false && !created.has(dir)) {
    fs.mkdirSync(/* turbopackIgnore: true */ dir, { recursive: true });
    created.add(dir);
  }
  return dir;
}

/** `<configDir>/backups`, where JSON files are copied before every save. */
export function backupsDir(dir = configDir()): string {
  return path.join(dir, "backups");
}
