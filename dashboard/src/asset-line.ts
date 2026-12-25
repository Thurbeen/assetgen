import { type Place, placeOf } from "../../core/src/bulk.ts";
import { ContractError } from "../../core/src/contract.ts";
import type { Manifest } from "../../core/src/documents.ts";
import { withQueuedWork } from "../../core/src/queued-work.ts";
import { applyReviews, asRecorded, loadManifest, readReviews, withItsOwnRecords } from "../../core/src/runner/plan.ts";
import { readQueue, Refusal } from "../../core/src/runner/queue.ts";
import type { QueueEntry } from "../../core/src/runner/schema.ts";
import {
  type LineEntry,
  type ResultFile,
  type Try,
  type VersionLine,
  type VersionResult,
  versionLine,
} from "../../core/src/version-line.ts";
import type { Scope } from "./api.ts";
import { hasManifest } from "./asset-versions.ts";
import type { Config } from "./config.ts";
import { Refused } from "./review.ts";
import { commandIn, storeOf } from "./scope.ts";
import { storedPicture, pictureTag, versionOf } from "./small-pictures.ts";

const PREVIEW_WIDTH = 160;

export type SmallPreview = { address: string; tag: string };
export type PlacedTry = Try & { place: Place; small: SmallPreview | null };
export type PlacedEntry = Omit<LineEntry, "results"> & {
  results: (Omit<VersionResult, "tries"> & { tries: PlacedTry[] })[];
};
export type AssetLine = Omit<VersionLine, "versions"> & { versions: PlacedEntry[] };

function smallPreview({ id, store }: Config, preview: string | null): SmallPreview | null {
  const picture = preview === null ? undefined : storedPicture(store, preview);
  if (preview === null || !picture) return null;
  const path = preview.split("/").map(encodeURIComponent).join("/");
  return {
    address: `/p/${encodeURIComponent(id)}/thumb/${path}?w=${PREVIEW_WIDTH}`,
    tag: pictureTag(versionOf(picture, PREVIEW_WIDTH)),
  };
}

const placed = <File extends ResultFile>(config: Config, file: File) => ({
  ...file,
  place: placeOf(config.store, file.path),
  small: smallPreview(config, file.preview),
});

function neverRan(asset: string, entries: QueueEntry[]): Manifest | undefined {
  const batch = entries.find((entry) => entry.batch.assets.some(({ id }) => id === asset))?.batch;
  const kind = batch?.assets.find(({ id }) => id === asset)?.kind;
  return batch && kind !== undefined ? { version: 2, project: batch.project, id: asset, kind, rounds: {} } : undefined;
}

function readLine(scope: Scope, asset: string): VersionLine {
  const store = storeOf(scope);
  const entries = readQueue(store).filter(({ batch }) => batch.assets.some(({ id }) => id === asset));
  const stored = hasManifest(store, asset) ? loadManifest(store, asset) : neverRan(asset, entries);
  if (!stored)
    throw new Refused(404, `no asset ${asset} in this project: ${commandIn(scope, "run list")} shows every asset`);
  const reviews = readReviews(store);
  const manifest = withItsOwnRecords(stored);
  const { decisions } = applyReviews(store, new Map([[asset, manifest]]), reviews, asRecorded);
  return versionLine({ ...withQueuedWork(store, manifest, decisions, entries), id: asset }, reviews);
}

export function assetLine(scope: Scope, asset: string): AssetLine {
  try {
    const { versions, ...line } = readLine(scope, asset);
    return {
      ...line,
      versions: versions.map((entry) => ({
        ...entry,
        results: entry.results.map((result) => ({
          ...result,
          tries: result.tries.map((each) => placed(scope.config, each)),
        })),
      })),
    };
  } catch (error) {
    if (error instanceof Refusal || error instanceof ContractError) throw new Refused(409, error.message);
    throw error;
  }
}
