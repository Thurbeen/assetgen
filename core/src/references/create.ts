import { existsSync } from "node:fs";
import { join } from "node:path";
import { kindOf, type ProjectConfig } from "../project/index.ts";
import { copyFileAtomic } from "../runner/files.ts";
import { addToQueue, assertRunnerStore, readQueue, Refusal } from "../runner/queue.ts";
import { NAME_PATTERN } from "../schema/common.ts";
import type { NewAsset, Picture, Reference } from "../schema/references.ts";
import { previewBatch } from "../workers/klein/designs.ts";
import type { KleinAsset } from "../workers/klein/index.ts";
import { MAX_STYLE_IMAGES, type StyleImage } from "../workers/klein/style.ts";
import { inForce, readDirections, styleInForce } from "./direction.ts";
import { changingStyle, readLibrary, referencePath } from "./library.ts";

const FIRST_ROUND = "r1";
const DEFAULT_SEED = 1;

export type Created = { asset: string; batch: string; direction: number | null; entries: string[]; missing: string[] };

type Usable = Reference & { picture: Picture };

const isUsable = (entry: Reference): entry is Usable => entry.state === "ready" && entry.picture !== undefined;

export function leadingEntries(store: string): string[] {
  const library = readLibrary(store);
  const direction = inForce(readDirections(store));
  if (!direction) return [];
  return direction.references
    .filter(({ id, sha256 }) =>
      library.some((entry) => entry.id === id && isUsable(entry) && entry.picture.sha256 === sha256),
    )
    .map(({ id }) => id)
    .slice(0, MAX_STYLE_IMAGES);
}

export function missingForStyle(store: string): string[] {
  const library = readLibrary(store);
  const ready = library.filter(({ state }) => state === "ready");
  const direction = inForce(readDirections(store));
  return [
    ...(library.length === 0 ? ["the reference library is empty"] : []),
    ...(library.length > 0 && ready.length === 0 ? ["every library entry is still a draft"] : []),
    ...(direction ? [] : ["no artistic direction is confirmed: the project's own style text is used"]),
  ];
}

export function assetsByEntry(store: string): Map<string, string[]> {
  const uses = new Map<string, Set<string>>();
  for (const { batch } of readQueue(store))
    for (const asset of batch.assets)
      for (const entry of asset.brief?.entries ?? []) uses.set(entry, (uses.get(entry) ?? new Set()).add(asset.id));
  return new Map([...uses].map(([entry, assets]) => [entry, [...assets]]));
}

function chosen(library: Reference[], ids: string[]): Reference[] {
  const entries = [...new Set(ids)].map((id) => {
    const entry = library.find((candidate) => candidate.id === id);
    if (!entry) throw new Refusal(`no entry ${id} in the library`);
    if (entry.state !== "ready") throw new Refusal(`${entry.title} (${id}) is a draft: mark it ready to use it`);
    return entry;
  });
  if (entries.filter(isUsable).length > MAX_STYLE_IMAGES)
    throw new Refusal(`an image is drawn from at most ${MAX_STYLE_IMAGES} pictures: choose fewer`);
  return entries;
}

type Sample = { entry: Usable; still: Picture["stills"][number]; at: number };

function samplesOf(entries: Usable[]): Sample[] {
  const first = entries.flatMap((entry) => entry.picture.stills.slice(0, 1).map((still) => ({ entry, still, at: 1 })));
  const more = entries.flatMap((entry) =>
    entry.picture.stills.slice(1).map((still, index) => ({ entry, still, at: index + 2 })),
  );
  return [...first, ...more].slice(0, MAX_STYLE_IMAGES);
}

function copiedInto(store: string, asset: string, { entry, still, at }: Sample): StyleImage {
  const name = `references/${entry.id}-${at}.png`;
  copyFileAtomic(referencePath(store, still.file), join(store, asset, name));
  return { name, file: name, sha256: still.sha256, takes: entry.takes, note: entry.note };
}

function refuseABadName(store: string, id: string) {
  if (!new RegExp(NAME_PATTERN).test(id))
    throw new Refusal("the asset's name takes letters, digits, dot, underscore, plus and hyphen");
  const queued = readQueue(store).some((entry) => entry.batch.assets.some((asset) => asset.id === id));
  if (queued || existsSync(join(store, id)))
    throw new Refusal(`the asset ${id} already exists: ask for a redo, or pick another name`);
}

function refused<Result>(work: () => Result): Result {
  try {
    return work();
  } catch (error) {
    if (error instanceof Error && !(error instanceof Refusal)) throw new Refusal(error.message);
    throw error;
  }
}

export const createAsset = (store: string, project: ProjectConfig, asked: NewAsset): Promise<Created> =>
  changingStyle(store, () => {
    assertRunnerStore(store);
    refuseABadName(store, asked.id);
    if (!asked.prompt.trim()) throw new Refusal("the asset needs a prompt: say what it is");
    refused(() => kindOf(project, asked.kind));
    const confirmed = inForce(readDirections(store));
    const entries = chosen(readLibrary(store), asked.entries ?? leadingEntries(store));
    const samples = samplesOf(entries.filter(isUsable));
    const asset: KleinAsset = {
      id: asked.id,
      kind: asked.kind,
      prompt: asked.prompt.trim(),
      seed: asked.seed ?? DEFAULT_SEED,
      ...styleInForce(project, confirmed),
      ...(entries.length ? { entries: entries.map(({ id }) => id) } : {}),
    };
    const batchOf = (styleImages: StyleImage[]) =>
      previewBatch({
        name: `previews-${asked.id}`,
        project: project.name,
        round: FIRST_ROUND,
        profile: project,
        assets: [{ ...asset, styleImages }],
        ...(asked.designs === undefined ? {} : { designs: asked.designs }),
      });
    refused(() => batchOf([]));
    const batch = batchOf(samples.map((sample) => copiedInto(store, asked.id, sample)));
    const queued = addToQueue(store, batch, `the new asset ${asked.id}`);
    return {
      asset: asked.id,
      batch: queued.batch.name,
      direction: confirmed?.version ?? null,
      entries: entries.map(({ id }) => id),
      missing: missingForStyle(store),
    };
  });
