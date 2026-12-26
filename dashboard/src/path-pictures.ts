import type { PathAsset } from "../../core/src/paths.ts";
import { modelSteps } from "../../core/src/result-type.ts";
import type { Config } from "./config.ts";
import { inbox } from "./inbox.ts";
import type { ModelPreview } from "./model-previews.ts";
import { currentModels } from "./pipeline.ts";
import { textsOfProblems } from "./pipeline-track.ts";
import { batchPaths, withPicture } from "./status.ts";
import { reportOf } from "./steps.ts";

type Pictured = PathAsset & { model?: string; preview?: ModelPreview };

function waitingModel(config: Config) {
  const item = inbox(config).groups.find(({ items }) => items.length)?.items[0];
  return item?.model ? { model: item.model, preview: item.preview } : undefined;
}

export function pathPictures(config: Config) {
  const { paths, answers } = batchPaths(config);
  const { assets } = reportOf(config);
  const makesModels = modelSteps(assets);
  const recorded = new Map(assets.map((asset) => [asset.id, asset]));
  const modelNow = currentModels(config);
  const withModel = (shown: PathAsset): Pictured => {
    const asset = recorded.get(shown.asset);
    const found = asset && modelNow(asset);
    return found ? { ...shown, model: found.model, preview: found.preview } : withPicture(config, shown);
  };
  const next = waitingModel(config);
  return {
    paths: paths.map(({ steps }) => ({
      steps: steps.map(({ name, shown }) => ({
        name,
        shown: shown.map((each) => (makesModels.has(name) ? withModel(each) : withPicture(config, each))),
      })),
    })),
    answers: { finished: { shown: answers.finished.shown.map(withModel) } },
    ...(next ? { next } : {}),
    texts: textsOfProblems(paths),
  };
}
