import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join, resolve } from "node:path";
import { configRoot, envVar } from "./compat.ts";
import { sha256OfFileSync } from "./runner/file-hash.ts";
import { copyFileAtomic } from "./runner/files.ts";

export const BULK_ROOT_VARIABLE = "BULK_ROOT";

export type Place = "synced" | "bulk" | "missing";

const bulkRoots = new Map<string, string | undefined>();

export function useBulkRoot(store: string, bulk: string | undefined) {
  bulkRoots.set(resolve(store), bulk ? resolve(bulk) : undefined);
}

export function bulkRootOf(store: string): string | undefined {
  if (!bulkRoots.has(resolve(store))) useBulkRoot(store, bulkRootNamedFor(store));
  return bulkRoots.get(resolve(store));
}

export const newFileIn = (store: string, relativePath: string): string =>
  existsSync(join(store, relativePath)) ? join(store, relativePath) : join(bulkRootOf(store) ?? store, relativePath);

const JOB_FOLDERS = "_pipeline/jobs/";

export function placeOf(store: string, relativePath: string): Place {
  const bulk = bulkRootOf(store);
  const inBulk = bulk !== undefined && existsSync(join(bulk, relativePath));
  if (inBulk && relativePath.startsWith(JOB_FOLDERS)) return "bulk";
  if (existsSync(join(store, relativePath))) return "synced";
  return inBulk ? "bulk" : "missing";
}

export const rootHolding = (store: string, relativePath: string): string =>
  placeOf(store, relativePath) === "bulk" ? (bulkRootOf(store) as string) : store;

export const fileIn = (store: string, relativePath: string): string =>
  join(rootHolding(store, relativePath), relativePath);

export const notFoundIn = (store: string): string =>
  bulkRootOf(store) === undefined ? "not found (no bulk folder given)" : "not found";

export const jobsFolder = (store: string): string => join(bulkRootOf(store) ?? store, "_pipeline", "jobs");

const IMAGES = new Set([".png", ".jpg", ".jpeg", ".webp"]);

export const imagesToKeep = (store: string, asset: string, paths: string[]): string[] =>
  paths
    .map((path) => `${asset}/${path}`)
    .filter((path) => IMAGES.has(extname(path).toLowerCase()) && placeOf(store, path) === "bulk");

export function keepApprovedImages(store: string, asset: string, outputs: Record<string, string>) {
  const changed = imagesToKeep(store, asset, Object.keys(outputs)).filter((path) => {
    if (sha256OfFileSync(fileIn(store, path)) !== outputs[path.slice(asset.length + 1)]) return true;
    copyFileAtomic(fileIn(store, path), join(store, path));
    return false;
  });
  if (changed.length) throw new Error(`${changed.join(", ")} changed since it was made`);
}

type ProjectEntry = { id?: unknown; store?: unknown; bulk?: unknown };
type ProjectsConfig = ProjectEntry & { bulk_root?: unknown; projects?: unknown };

const expandHome = (path: string) => (path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value ? expandHome(value) : undefined;

export const projectsConfigFile = (env: NodeJS.ProcessEnv): string =>
  envVar(env, "DASHBOARD_CONFIG") || join(configRoot(env), "dashboard.json");

function readProjectsConfig(configFile: string): ProjectsConfig | undefined {
  if (!existsSync(configFile)) return undefined;
  try {
    return JSON.parse(readFileSync(configFile, "utf8")) as ProjectsConfig;
  } catch (error) {
    throw new Error(`the projects config ${configFile} cannot be read: ${(error as Error).message}`);
  }
}

const isEntryOf = (store: string) => (entry: ProjectEntry) => {
  const entryStore = text(entry.store);
  return entryStore !== undefined && resolve(entryStore) === resolve(store);
};

export function bulkRootInConfig(store: string, configFile: string): string | undefined {
  const config = readProjectsConfig(configFile);
  if (!config) return undefined;
  const machineRoot = text(config.bulk_root);
  if (!Array.isArray(config.projects))
    return config.store === undefined || isEntryOf(store)(config) ? (text(config.bulk) ?? machineRoot) : undefined;
  const project = (config.projects as ProjectEntry[]).find(isEntryOf(store));
  if (!project) return undefined;
  const id = typeof project.id === "string" ? project.id : undefined;
  return text(project.bulk) ?? (machineRoot && id ? join(machineRoot, id) : undefined);
}

function bulkRootNamedFor(store: string): string | undefined {
  const configFile = projectsConfigFile(process.env);
  const config = readProjectsConfig(configFile);
  const entries = Array.isArray(config?.projects) ? (config.projects as ProjectEntry[]) : config ? [config] : [];
  return entries.some(isEntryOf(store)) ? bulkRootInConfig(store, configFile) : undefined;
}
