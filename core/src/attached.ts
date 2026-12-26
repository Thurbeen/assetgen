import { existsSync } from "node:fs";
import { join } from "node:path";
import { parse } from "./contract.ts";
import { own, writeJsonAtomic } from "./runner/files.ts";
import { PIPELINE } from "./runner/queue.ts";
import { type AttachedResult, AttachedResults } from "./schema/attached.ts";
import { readJson } from "./store.ts";

export type Origin = Pick<AttachedResult, "from" | "version">;

const attachedPath = (store: string) => join(store, PIPELINE, "attached.json");

export function attachedResults(store: string): AttachedResults["assets"] {
  const path = attachedPath(store);
  return existsSync(path) ? parse(AttachedResults, readJson(path), path).assets : {};
}

export const attachedTo = (store: string, asset: string): AttachedResult[] => own(attachedResults(store), asset) ?? [];

export const shownOn = (store: string, origin: string): { asset: string; version: number }[] =>
  Object.entries(attachedResults(store)).flatMap(([asset, results]) =>
    results.filter(({ from }) => from === origin).map(({ version }) => ({ asset, version })),
  );

export const isSameOrigin =
  (one: Origin) =>
  (other: Origin): boolean =>
    one.from === other.from && one.version === other.version;

export function saveAttached(store: string, asset: string, results: AttachedResult[]) {
  const { [asset]: _before, ...others } = attachedResults(store);
  const assets = results.length ? { ...others, [asset]: results } : others;
  const document = { schema: 1, assets } satisfies AttachedResults;
  const path = attachedPath(store);
  writeJsonAtomic(path, parse(AttachedResults, document, path));
}
