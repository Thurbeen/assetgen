import { type Origin, attachedTo, type ShownOn, shownOn } from "../../core/src/attached.ts";
import { type Place, placeOf } from "../../core/src/bulk.ts";
import { ContractError } from "../../core/src/contract.ts";
import { keptVersion } from "../../core/src/current-version.ts";
import type { Manifest } from "../../core/src/documents.ts";
import { whatReviewAsks } from "../../core/src/review-asks.ts";
import { undecidedSteps } from "../../core/src/asked-steps.ts";
import { withQueuedWork } from "../../core/src/queued-work.ts";
import { applyReviews, asRecorded, loadManifest, readReviews, withItsOwnRecords } from "../../core/src/runner/plan.ts";
import { readQueue } from "../../core/src/runner/queue.ts";
import type { QueueEntry } from "../../core/src/runner/schema.ts";
import type { AttachedResult } from "../../core/src/schema/attached.ts";
import {
  type LineEntry,
  type ResultFile,
  type Try,
  type VersionLine,
  type VersionResult,
  versionLine,
} from "../../core/src/version-line.ts";
import type { Scope } from "./api.ts";
import { hasManifest, refusedInWords } from "./asset-versions.ts";
import { versionsOf } from "../../core/src/versions.ts";
import type { Config } from "./config.ts";
import { Refused } from "./review.ts";
import { clipReader, clipsShown, type MovedSince, movedIn, type WithClips } from "./line-clips.ts";
import { commandIn, storeOf } from "./scope.ts";
import { type ModelPreview, previewsOf, type SmallPreview, smallOf } from "./model-previews.ts";

type ShownPreview = { address: string; tag: SmallPreview["tag"] | null } & Partial<Pick<ModelPreview, "shows">>;
export type PlacedTry = Try & WithClips & { place: Place; small: ShownPreview | null; says?: string };
export type PlacedEntry = Omit<LineEntry, "results"> & {
  results: (Omit<VersionResult, "tries"> & { tries: PlacedTry[] })[];
  moved: MovedSince[];
};
type UnmovedEntry = Omit<PlacedEntry, "moved">;
export type AttachedEntry = AttachedResult & {
  after: number | null;
  made: UnmovedEntry | null;
  still: string | null;
  not_read?: string;
};
export type AssetLine = Omit<VersionLine, "versions"> & {
  versions: PlacedEntry[];
  attached: AttachedEntry[];
  shown_on: ShownOn[];
  attached_not_read?: string;
};

type Placing = {
  config: Config;
  previewOf: (path: string) => ModelPreview;
  clipsOf: ReturnType<typeof clipReader>;
};

function smallPreview({ config, previewOf }: Placing, kind: VersionResult["kind"], file: ResultFile) {
  if (kind === "picture") return { small: (file.preview !== null && smallOf(config, file.preview)) || null };
  const { shows, address, tag, says } = previewOf(file.path);
  return {
    small: address === null ? null : { address, tag, shows },
    ...(says === null ? {} : { says }),
  };
}

function placed(placing: Placing, kind: VersionResult["kind"], file: Try): PlacedTry {
  const place = placeOf(placing.config.store, file.path);
  return {
    ...file,
    place,
    ...smallPreview(placing, kind, file),
    ...(kind === "model" ? { clips: clipsShown(placing.clipsOf, { path: file.path, place }) } : {}),
  };
}

function withWhatMoved(entries: UnmovedEntry[], { clipsOf }: Placing): PlacedEntry[] {
  const told: PlacedEntry[] = entries.map((entry) => ({ ...entry, moved: [] }));
  return told.map((entry, index) => ({ ...entry, moved: movedIn(entry, told.slice(0, index), clipsOf) }));
}

function neverRan(asset: string, entries: QueueEntry[]): Manifest | undefined {
  const batch = entries.find((entry) => entry.batch.assets.some(({ id }) => id === asset))?.batch;
  const kind = batch?.assets.find(({ id }) => id === asset)?.kind;
  return batch && kind !== undefined ? { version: 2, project: batch.project, id: asset, kind, rounds: {} } : undefined;
}

function readLine(scope: Scope, asset: string): { line: VersionLine; placing: Placing } {
  const store = storeOf(scope);
  const entries = readQueue(store).filter(({ batch }) => batch.assets.some(({ id }) => id === asset));
  const stored = hasManifest(store, asset) ? loadManifest(store, asset) : neverRan(asset, entries);
  if (!stored)
    throw new Refused(404, `no asset ${asset} in this project: ${commandIn(scope, "run list")} shows every asset`);
  const reviews = readReviews(store);
  const manifest = withItsOwnRecords(stored);
  const { decisions } = applyReviews(store, new Map([[asset, manifest]]), reviews, asRecorded);
  const undecided = undecidedSteps(store, manifest, decisions, entries);
  const kept = keptVersion(store, asset);
  const asked = whatReviewAsks(asset, versionsOf(manifest), undecided, kept?.version);
  const shown = { ...withQueuedWork(store, manifest, decisions, entries), id: asset };
  const line = versionLine(shown, reviews, asked, kept);
  const placing = {
    config: scope.config,
    previewOf: previewsOf(scope.config, stored, entries),
    clipsOf: clipReader(store, asset, versionsOf(shown)),
  };
  return { line, placing };
}

type PlacedLine = { line: Omit<VersionLine, "versions">; entries: UnmovedEntry[]; placing: Placing };

function placedLine(scope: Scope, asset: string): PlacedLine {
  const {
    line: { versions, ...line },
    placing,
  } = readLine(scope, asset);
  const entries = versions.map((entry) => ({
    ...entry,
    results: entry.results.map((result) => ({
      ...result,
      tries: result.tries.map((each) => placed(placing, result.kind, each)),
    })),
  }));
  return { line, entries, placing };
}

export const madeUnder = (scope: Scope, asset: string): UnmovedEntry[] =>
  refusedInWords(() => placedLine(scope, asset).entries);

type ReadOrigin = Pick<AttachedEntry, "made" | "not_read">;

function originReader(scope: Scope): (origin: Origin) => ReadOrigin {
  const read = new Map<string, UnmovedEntry[] | { problem: string }>();
  const entriesOf = (asset: string) => {
    try {
      return madeUnder(scope, asset);
    } catch (error) {
      if (error instanceof Refused) return { problem: error.message };
      throw error;
    }
  };
  return ({ from, version }) => {
    const entries = read.get(from) ?? entriesOf(from);
    read.set(from, entries);
    if ("problem" in entries) return { made: null, not_read: entries.problem };
    const made = entries.find((entry) => entry.version === version);
    return made ? { made } : { made: null, not_read: `${from} has no Version ${version}` };
  };
}

const placeInTime = ({ made, attached_at }: ReadOrigin & AttachedResult) => Date.parse(made?.at ?? attached_at);

function stillHere(scope: Scope, { made }: ReadOrigin): string | null {
  const still = made?.preview ?? null;
  return still !== null && placeOf(storeOf(scope), still) !== "missing" ? still : null;
}

function attachedEntries(scope: Scope, asset: string, versions: UnmovedEntry[]): AttachedEntry[] {
  const readOrigin = originReader(scope);
  return attachedTo(storeOf(scope), asset)
    .map((attached) => ({ ...attached, ...readOrigin(attached) }))
    .sort((one, other) => placeInTime(one) - placeInTime(other))
    .map((entry) => ({
      ...entry,
      still: stillHere(scope, entry),
      after: versions.findLast(({ at }) => Date.parse(at) <= placeInTime(entry))?.version ?? null,
    }));
}

type Links = Pick<AssetLine, "attached" | "shown_on" | "attached_not_read">;

function linksOf(scope: Scope, asset: string, versions: UnmovedEntry[]): Links {
  try {
    return { attached: attachedEntries(scope, asset, versions), shown_on: shownOn(storeOf(scope), asset) };
  } catch (error) {
    if (error instanceof ContractError) return { attached: [], shown_on: [], attached_not_read: error.message };
    throw error;
  }
}

export const assetLine = (scope: Scope, asset: string): AssetLine =>
  refusedInWords(() => {
    const { line, entries, placing } = placedLine(scope, asset);
    return {
      ...line,
      versions: withWhatMoved(entries, placing),
      ...linksOf(scope, asset, entries),
    };
  });
