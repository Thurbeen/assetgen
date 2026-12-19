import { existsSync } from "node:fs";
import { extname, join, resolve } from "node:path";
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
