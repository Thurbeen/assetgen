import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

type Warn = (message: string) => void;

export const NAME = "thurcast";
export const DISPLAY_NAME = "Thurcast";
export const FORMER_NAME = "assetsmith";
export const FORMER_EVENT_NAME = "assetgen";

const warnOnStderr: Warn = (message) => console.error(`${NAME}: ${message}`);

const capitalized = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

const renamed = (name: string, from: string, to: string) =>
  name
    .replaceAll(from, to)
    .replaceAll(from.toUpperCase(), to.toUpperCase())
    .replaceAll(capitalized(from), capitalized(to));

export const legacyName = (name: string) => renamed(name, NAME, FORMER_NAME);

export const currentName = (name: string) =>
  renamed(renamed(name, FORMER_NAME, NAME), FORMER_EVENT_NAME, NAME);

const warnedVariables = new Set<string>();

export function envVar(env: NodeJS.ProcessEnv, suffix: string, warn: Warn = warnOnStderr): string | undefined {
  const current = `${NAME.toUpperCase()}_${suffix}`;
  const legacy = legacyName(current);
  if (env[current]) return env[current];
  if (!env[legacy]) return undefined;
  if (!warnedVariables.has(legacy)) {
    warnedVariables.add(legacy);
    warn(`${legacy} is deprecated, use ${current}`);
  }
  return env[legacy];
}

const warnedRoots = new Set<string>();

export function usableRoot(path: string, warn: Warn = warnOnStderr): string {
  const old = join(dirname(path), legacyName(basename(path)));
  if (existsSync(path) || !existsSync(old)) return path;
  if (!warnedRoots.has(old)) {
    warnedRoots.add(old);
    warn(`${old} is deprecated, move it to ${path}`);
  }
  return old;
}

const homeOf = (env: NodeJS.ProcessEnv) => env.HOME || homedir();

export const configRoot = (env: NodeJS.ProcessEnv = process.env, warn?: Warn) =>
  usableRoot(join(env.XDG_CONFIG_HOME || join(homeOf(env), ".config"), NAME), warn);

export const cacheRoot = (env: NodeJS.ProcessEnv = process.env, warn?: Warn) =>
  usableRoot(join(env.XDG_CACHE_HOME || join(homeOf(env), ".cache"), NAME), warn);
