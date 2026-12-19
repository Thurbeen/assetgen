import { cpSync, existsSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

type Warn = (message: string) => void;

const warnOnStderr: Warn = (message) => console.error(`assetsmith: ${message}`);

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
  const staging = join(dirname(created), `.${basename(created)}.migrating-${process.pid}`);
  rmSync(staging, { recursive: true, force: true });
  try {
    cpSync(old, staging, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    writeFileSync(join(staging, MARKER), `${new Date().toISOString()}\n`);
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

export function migrateLegacyRoots(env: NodeJS.ProcessEnv = process.env, warn: Warn = warnOnStderr) {
  const home = env.HOME || homedir();
  const parents = [env.XDG_CONFIG_HOME || join(home, ".config"), env.XDG_STATE_HOME || join(home, ".local", "state")];
  for (const parent of parents) {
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
