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

export type ShownOn = { asset: string } & Pick<AttachedResult, "version" | "attached_at">;

export const shownOn = (store: string, origin: string): ShownOn[] =>
  Object.entries(attachedResults(store)).flatMap(([asset, results]) =>
    results.filter(({ from }) => from === origin).map(({ version, attached_at }) => ({ asset, version, attached_at })),
  );

export function linkDates(store: string): Record<string, string[]> {
  const dates = new Map<string, string[]>();
  for (const [asset, results] of Object.entries(attachedResults(store)))
    for (const { from, attached_at } of results)
      for (const linked of [asset, from]) dates.set(linked, [...(dates.get(linked) ?? []), attached_at]);
  return Object.fromEntries(dates);
}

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
