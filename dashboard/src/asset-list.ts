import type { ResultType } from "../../core/src/result-type.ts";
import type { Config } from "./config.ts";
import { board } from "./pipeline.ts";
import { newestPicture, reviewState } from "./review.ts";

type BoardRow = ReturnType<typeof board>["assets"][number];
export type ListedAsset = Pick<BoardRow, "asset" | "kind" | "types" | "picture" | "model"> & {
  state: BoardRow["state"] | null;
};

function drawnOutsideRuns(config: Config, onBoard: Set<string>): ListedAsset[] {
  const { toReview, approved, commented, openFindings, waitingQa } = reviewState(config);
  return [...toReview, ...approved, ...commented, ...openFindings, ...waitingQa]
    .filter(({ asset }) => !onBoard.has(asset))
    .map(({ asset, kind }) => {
      const picture = newestPicture(config, asset);
      return { asset, kind: kind ?? "", types: ["2d"], state: null, ...(picture ? { picture } : {}) };
    });
}

export function assetList(config: Config): ListedAsset[] {
  const rows = board(config).assets;
  return [...rows, ...drawnOutsideRuns(config, new Set(rows.map(({ asset }) => asset)))].sort((a, b) =>
    a.asset.localeCompare(b.asset),
  );
}

export function countsByType(assets: ListedAsset[]): Record<ResultType, number> {
  const count = (type: ResultType) => assets.filter(({ types }) => types.includes(type)).length;
  return { "2d": count("2d"), "3d": count("3d") };
}
