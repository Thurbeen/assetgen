import { keptVersion } from "../../core/src/current-version.ts";
import { existsSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { fileIn, placeOf } from "../../core/src/bulk.ts";
import { ContractError } from "../../core/src/contract.ts";
import type { Manifest } from "../../core/src/documents.ts";
import {
  failureOf,
  lightEnough,
  type ModelFile,
  type Still,
  stillFolder,
  stillOf,
  whyNothingCanDraw,
} from "../../core/src/model-still.ts";
import type { QueueEntry } from "../../core/src/runner/schema.ts";
import { readManifest } from "../../core/src/store.ts";
import {
  currentModel,
  modelsIn,
  modelsInLiveRecord,
  type PinnedInputs,
  type RecordedModel,
} from "../../core/src/version-line.ts";
import { versionsOf } from "../../core/src/versions.ts";
import type { Config } from "./config.ts";
import { pictureTag, storedPicture, versionOf } from "./small-pictures.ts";

export const PREVIEW_WIDTH = 160;

export type SmallPreview = { address: string; tag: string };
export type ModelPreview = {
  shows: "model" | "picture" | "nothing";
  address: string | null;
  tag: string | null;
  says: string | null;
};

type Drawing = Still | { why: string } | { model: ModelFile };
type PreviewOf = (path: string) => ModelPreview;

const NOT_THE_MODEL = "The picture, not the model";
const NO_PREVIEW = "No preview of the model";
export const NOT_RECORDED = "its file is not in the record of the asset";
const KEY_SHOWN = 12;

const inAddress = (path: string) => path.split("/").map(encodeURIComponent).join("/");

export function smallOf({ id, store }: Config, path: string): SmallPreview | undefined {
  const base = `/p/${encodeURIComponent(id)}`;
  const picture = storedPicture(store, path);
  if (picture)
    return {
      address: `${base}/thumb/${inAddress(path)}?w=${PREVIEW_WIDTH}`,
      tag: pictureTag(versionOf(picture, PREVIEW_WIDTH)),
    };
  if (extname(path) === ".png" || placeOf(store, path) === "missing") return undefined;
  return { address: `${base}/file/${inAddress(path)}`, tag: pictureTag(versionOf(fileIn(store, path), PREVIEW_WIDTH)) };
}

export function drawingOf({ store }: Config, path: string, { sha256, lighter }: RecordedModel): Drawing {
  const toDraw = () =>
    lightEnough([path, ...(lighter && lighter !== path ? [lighter] : [])].map((each) => fileIn(store, each)));
  const still = stillOf(sha256, () => {
    const found = toDraw();
    return "file" in found ? found.file : undefined;
  });
  if (still) return still;
  const drawable = toDraw();
  if ("why" in drawable) return drawable;
  const model = { sha256, file: drawable.file };
  const why = failureOf(model) ?? whyNothingCanDraw();
  return why === undefined ? { model } : { why };
}

function previewOfModel(config: Config, path: string, recorded: RecordedModel | undefined): ModelPreview {
  if (!recorded) return { shows: "nothing", address: null, tag: null, says: `${NO_PREVIEW}: ${NOT_RECORDED}` };
  const drawing = drawingOf(config, path, recorded);
  const address = `/p/${encodeURIComponent(config.id)}/thumb/${inAddress(path)}?w=${PREVIEW_WIDTH}`;
  if ("made" in drawing)
    return {
      shows: "model",
      address: `${address}&still=${recorded.sha256.slice(0, KEY_SHOWN)}-${drawing.maker}`,
      tag: pictureTag(versionOf(drawing.made, PREVIEW_WIDTH)),
      says: null,
    };
  const source = recorded.source === null ? undefined : smallOf(config, recorded.source);
  const why = "why" in drawing ? drawing.why : undefined;
  if (!source)
    return {
      shows: "nothing",
      address: why === undefined ? address : null,
      tag: null,
      says: `${NO_PREVIEW}${why === undefined ? " yet, and no picture it was made from" : `: ${why}`}`,
    };
  return {
    shows: "picture",
    address: why === undefined ? `${address}&from=${encodeURIComponent(recorded.source ?? "")}` : source.address,
    tag: source.tag,
    says: `${NOT_THE_MODEL}${why === undefined ? " yet" : `: ${why}`}`,
  };
}

export const pinsOfAsset = (entries: QueueEntry[], asset: string): PinnedInputs[] =>
  entries.flatMap(({ batch }) => batch.assets.flatMap(({ id, inputs }) => (id === asset && inputs ? [inputs] : [])));

export function previewsOf(config: Config, manifest: Manifest, entries: QueueEntry[]): PreviewOf {
  const models = modelsIn(manifest, pinsOfAsset(entries, manifest.id));
  return (path) => previewOfModel(config, path, models.get(path));
}

function storedManifest(store: string, asset: string): ReturnType<typeof readManifest> | undefined {
  if (!existsSync(join(store, asset, "manifest.json"))) return undefined;
  try {
    return readManifest(store, asset);
  } catch (error) {
    if (error instanceof ContractError) return undefined;
    throw error;
  }
}

type AssetModels = { models: Map<string, RecordedModel>; current: string | null };

function modelsOf(store: string, asset: string, pinned: PinnedInputs[]): AssetModels {
  const stored = storedManifest(store, asset);
  if (!stored) return { models: new Map(), current: null };
  if (stored.contract === "v1") return { models: modelsInLiveRecord(stored.manifest), current: null };
  const versions = versionsOf(stored.manifest);
  return {
    models: modelsIn(stored.manifest, pinned, versions),
    current: currentModel(stored.manifest, versions, keptVersion(store, asset)),
  };
}

type StoreModels = { previewOf: PreviewOf; currentModelOf: (asset: string) => string | null };

export function modelsInStore(config: Config, entries: QueueEntry[]): StoreModels {
  const byAsset = new Map<string, AssetModels>();
  const readOnce = (asset: string): AssetModels => {
    const known = byAsset.get(asset) ?? modelsOf(config.store, asset, pinsOfAsset(entries, asset));
    byAsset.set(asset, known);
    return known;
  };
  return {
    previewOf: (path) => previewOfModel(config, path, readOnce(path.split("/")[0] ?? "").models.get(path)),
    currentModelOf: (asset) => readOnce(asset).current,
  };
}

export const previewsInStore = (config: Config, entries: QueueEntry[]): PreviewOf =>
  modelsInStore(config, entries).previewOf;

export function recordedModel({ store }: Config, path: string): RecordedModel | undefined {
  return modelsOf(store, path.split("/")[0] ?? "", []).models.get(path);
}

export const stillsMark = (): string =>
  `${statSync(stillFolder(), { throwIfNoEntry: false, bigint: true })?.mtimeNs ?? ""} ${whyNothingCanDraw() ?? ""}`;
