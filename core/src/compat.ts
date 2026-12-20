import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

type Warn = (message: string) => void;

export const NAME = "assetsmith";

const warnOnStderr: Warn = (message) => console.error(`${NAME}: ${message}`);

export const legacyName = (name: string) =>
  name
    .replace(/assetsmith/g, "assetgen")
    .replace(/ASSETSMITH/g, "ASSETGEN")
    .replace(/Assetsmith/g, "Assetgen");

export const currentName = (name: string) =>
  name
    .replace(/assetgen/g, "assetsmith")
    .replace(/ASSETGEN/g, "ASSETSMITH")
    .replace(/Assetgen/g, "Assetsmith");

const warnedVariables = new Set<string>();

export function envVar(env: NodeJS.ProcessEnv, suffix: string, warn: Warn = warnOnStderr): string | undefined {
  const current = `ASSETSMITH_${suffix}`;
  const legacy = legacyName(current);
  if (env[current]) return env[current];
  if (!env[legacy]) return undefined;
  if (!warnedVariables.has(legacy)) {
    warnedVariables.add(legacy);
    warn(`${legacy} is deprecated, use ${current}`);
  }
  return env[legacy];
}

const MARKER = `.migrated-from-${legacyName("assetsmith")}`;

function copyRoot(old: string, created: string) {
  const staging = join(dirname(created), `${STAGING_PREFIX}${process.pid}`);
  rmSync(staging, { recursive: true, force: true });
  try {
    cpSync(old, staging, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    if (!lstatSync(old).isSymbolicLink()) writeFileSync(join(staging, MARKER), `${new Date().toISOString()}\n`);
    renameSync(staging, created);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

const present = (path: string) => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

const STAGING_PREFIX = ".assetsmith.migrating-";

const MAX_PID = 4194304;

const processExists = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
};

function removeStaleStaging(parent: string, list: (folder: string) => string[]) {
  let names: string[];
  try {
    names = list(parent);
  } catch {
    return;
  }
  for (const name of names.filter((entry) => entry.startsWith(STAGING_PREFIX))) {
    const suffix = name.slice(STAGING_PREFIX.length);
    const pid = /^\d+$/.test(suffix) ? Number(suffix) : 0;
    if (pid < 1 || pid > MAX_PID || processExists(pid)) continue;
    try {
      rmSync(join(parent, name), { recursive: true, force: true });
    } catch {}
  }
}

export function migrateLegacyRoots(
  env: NodeJS.ProcessEnv = process.env,
  warn: Warn = warnOnStderr,
  list: (folder: string) => string[] = readdirSync,
) {
  const home = env.HOME || homedir();
  const parents = [env.XDG_CONFIG_HOME || join(home, ".config"), env.XDG_STATE_HOME || join(home, ".local", "state")];
  for (const parent of parents) {
    removeStaleStaging(parent, list);
    const old = join(parent, legacyName("assetsmith"));
    const created = join(parent, "assetsmith");
    if (!present(old) || present(created)) continue;
    try {
      mkdirSync(parent, { recursive: true });
      copyRoot(old, created);
      warn(`copied ${old} to ${created}; the old folder is kept and no longer read`);
    } catch (error) {
      warn(`could not copy ${old} to ${created}: ${(error as Error).message}`);
    }
  }
}

export function usableRoot(path: string, warn: Warn = warnOnStderr): string {
  const old = join(dirname(path), legacyName(basename(path)));
  if (existsSync(path) || !existsSync(old)) return path;
  warn(`${old} is deprecated, move it to ${path}`);
  return old;
}
