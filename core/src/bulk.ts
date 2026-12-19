import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join, resolve } from "node:path";
import { envVar } from "./compat.ts";
import { copyFileAtomic } from "./runner/files.ts";

export const BULK_ROOT_VARIABLE = "BULK_ROOT";

export type Place = "synced" | "bulk" | "missing";

const bulkRoots = new Map<string, string>();

export function useBulkRoot(store: string, bulk: string | undefined) {
  if (!bulk) bulkRoots.delete(resolve(store));
  else bulkRoots.set(resolve(store), resolve(bulk));
}

export const bulkRootOf = (store: string): string | undefined => bulkRoots.get(resolve(store));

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

export const jobsFolder = (store: string): string => join(bulkRootOf(store) ?? store, "_pipeline", "jobs");

const IMAGES = new Set([".png", ".jpg", ".jpeg", ".webp"]);

export function keepApprovedImages(store: string, asset: string, paths: string[]) {
  for (const path of paths) {
    const relativePath = `${asset}/${path}`;
    if (IMAGES.has(extname(path).toLowerCase()) && placeOf(store, relativePath) === "bulk")
      copyFileAtomic(fileIn(store, relativePath), join(store, relativePath));
  }
}

type ProjectEntry = { id?: unknown; store?: unknown; bulk?: unknown };
type ProjectsConfig = ProjectEntry & { bulk_root?: unknown; projects?: unknown };

const expandHome = (path: string) => (path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value ? expandHome(value) : undefined;

export const projectsConfigFile = (env: NodeJS.ProcessEnv): string =>
  envVar(env, "DASHBOARD_CONFIG") ||
  join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "assetsmith", "dashboard.json");

export function bulkRootInConfig(store: string, configFile: string): string | undefined {
  if (!existsSync(configFile)) return undefined;
  let config: ProjectsConfig;
  try {
    config = JSON.parse(readFileSync(configFile, "utf8")) as ProjectsConfig;
  } catch (error) {
    throw new Error(`the projects config ${configFile} cannot be read: ${(error as Error).message}`);
  }
  const machineRoot = text(config.bulk_root);
  const sameStore = (entry: ProjectEntry) => {
    const entryStore = text(entry.store);
    return entryStore !== undefined && resolve(entryStore) === resolve(store);
  };
  if (!Array.isArray(config.projects))
    return config.store === undefined || sameStore(config) ? (text(config.bulk) ?? machineRoot) : undefined;
  const project = (config.projects as ProjectEntry[]).find(sameStore);
  if (!project) return undefined;
  const id = typeof project.id === "string" ? project.id : undefined;
  return text(project.bulk) ?? (machineRoot && id ? join(machineRoot, id) : undefined);
}
