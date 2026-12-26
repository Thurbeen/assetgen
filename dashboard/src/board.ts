import { boardOf } from "../../core/src/board.ts";
import { fileIn } from "../../core/src/bulk.ts";
import { clipsOfModel } from "../../core/src/model-clips.ts";
import { modelOf, type ResultType, typesOf } from "../../core/src/result-type.ts";
import { readQueue } from "../../core/src/runner/queue.ts";
import type { AssetSteps } from "../../core/src/steps.ts";
import { readingManifestsOnce } from "../../core/src/store.ts";
import type { Config } from "./config.ts";
import { modelsInStore } from "./model-previews.ts";
import { newestPicture } from "./review.ts";
import { reportOf } from "./steps.ts";

export const board = (config: Config) => readingManifestsOnce(() => readBoard(config));

export function currentModels(config: Config) {
  const { previewOf, currentModelOf } = modelsInStore(config, readQueue(config.store));
  return (asset: AssetSteps) => {
    const found = modelOf(asset, currentModelOf(asset.id));
    return found && { ...found, preview: previewOf(found.model) };
  };
}

function readBoard(config: Config) {
  const made = reportOf(config);
  const report = boardOf(made);
  const assets = new Map(made.assets.map((asset) => [asset.id, asset]));
  const modelNow = currentModels(config);
  const runUrl = (asset: string, batch: string) =>
    `/p/${config.id}/activity?run=${encodeURIComponent(`${asset}|${batch}`)}`;
  return {
    ...report,
    assets: report.assets.map((row) => {
      const asset = assets.get(row.asset);
      const model = asset && modelNow(asset);
      const picture = newestPicture(config, row.asset) ?? model?.made_from;
      return {
        ...row,
        url: runUrl(row.asset, row.batch),
        types: asset ? typesOf(asset) : (["2d"] satisfies ResultType[]),
        ...(picture ? { picture } : {}),
        ...(model
          ? {
              model: {
                ...model,
                animations: clipsOfModel(fileIn(config.store, model.model)),
              },
            }
          : {}),
      };
    }),
  };
}
