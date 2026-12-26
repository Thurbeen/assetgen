import { statSync } from "node:fs";
import { fileIn } from "../../core/src/bulk.ts";
import {
  type Clip,
  type ClipFacts,
  clipFactsOf,
  type Moved,
  movedBetween,
  shownClip,
} from "../../core/src/model-clips.ts";
import type { AssetVersion } from "../../core/src/versions.ts";
import type { PlacedEntry, PlacedTry } from "./asset-line.ts";

type NotRead = { version: number; missing: boolean };
export type MovedSince = Moved & { since: number | null; tried: string | null; not_read: NotRead[] };
export type WithClips = { clips?: Clip[] | null };

type ClipsOf = (file: Pick<PlacedTry, "path" | "place">) => ClipFacts[] | null;

const known = new Map<string, ClipFacts[]>();

export function clipReader(store: string, asset: string, versions: AssetVersion[]): ClipsOf {
  const recorded = new Map<string, string>(
    versions.flatMap(({ steps }) =>
      steps.flatMap(({ record }) =>
        Object.entries(record.outputs).map(([path, sha256]) => [`${asset}/${path}`, sha256] satisfies [string, string]),
      ),
    ),
  );
  const readFacts: ClipsOf = ({ path, place }) => {
    if (place === "missing") return null;
    const file = fileIn(store, path);
    const stat = statSync(file, { throwIfNoEntry: false });
    const sha256 = recorded.get(path);
    const contents = stat && sha256 !== undefined ? `${sha256}:${stat.size}:${stat.mtimeMs}` : undefined;
    const before = contents === undefined ? undefined : known.get(contents);
    if (before) return before;
    const facts = clipFactsOf(file);
    if (facts && contents !== undefined) known.set(contents, facts);
    return facts;
  };
  const answered = new Map<string, ClipFacts[] | null>();
  return (file) => {
    const before = answered.get(file.path);
    if (before !== undefined) return before;
    const facts = readFacts(file);
    answered.set(file.path, facts);
    return facts;
  };
}

export function clipsShown(clipsOf: ClipsOf, file: Pick<PlacedTry, "path" | "place">): Clip[] | null {
  return clipsOf(file)?.map(shownClip) ?? null;
}

const modelTries = ({ results }: PlacedEntry) => results.findLast(({ kind }) => kind === "model")?.tries ?? [];

function modelOf(entry: PlacedEntry): PlacedTry | undefined {
  const { preview } = entry;
  const every = modelTries(entry);
  const here = every.filter(({ place }) => place !== "missing");
  const tries = here.length ? here : every;
  return tries.find((each) => each.preview !== null && each.preview === preview) ?? tries[0];
}

function modelBefore(entry: PlacedEntry, earlier: PlacedEntry[]) {
  const started = earlier.filter(({ version }) => version === entry.changed?.since);
  const older = [...started, ...earlier.toReversed()].find(modelOf);
  const model = older && modelOf(older);
  return older && model && { version: older.version, model };
}

function triedName(entry: PlacedEntry, model: PlacedTry): string | null {
  const tries = modelTries(entry);
  return tries.length > 1 ? (model.name ?? `try ${tries.indexOf(model) + 1}`) : null;
}

const notRead = (version: number, { place }: PlacedTry): NotRead => ({ version, missing: place === "missing" });

export function movedIn(entry: PlacedEntry, earlier: PlacedEntry[], clipsOf: ClipsOf): MovedSince | null {
  const model = modelOf(entry);
  if (!model) return null;
  const before = modelBefore(entry, earlier);
  const [old, now] = [before ? clipsOf(before.model) : [], clipsOf(model)];
  return {
    since: before?.version ?? null,
    tried: triedName(entry, model),
    not_read: [
      ...(now ? [] : [notRead(entry.version, model)]),
      ...(before && !old ? [notRead(before.version, before.model)] : []),
    ],
    ...(old && now ? movedBetween(old, now) : { added: [], replaced: [], same: [], removed: [] }),
  };
}
