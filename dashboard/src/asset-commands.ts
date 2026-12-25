import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { addedModelBatch } from "../../core/src/added-model.ts";
import { fileIn } from "../../core/src/bulk.ts";
import { NAME } from "../../core/src/compat.ts";
import { kindOf } from "../../core/src/project/index.ts";
import { refusingInWords } from "../../core/src/references/create.ts";
import { sha256Of } from "../../core/src/references/library.ts";
import { ADDED_MODEL_STAGE, isResultType, RESULT_TYPES, type ResultType } from "../../core/src/result-type.ts";
import { isHeld, runnerLockName } from "../../core/src/runner/lock.ts";
import { agentNamed, COMMAND_LINE_AGENT } from "../../core/src/run-starter.ts";
import { queueBatch, runLocally } from "../../core/src/runner/local.ts";
import { Refusal } from "../../core/src/runner/queue.ts";
import type { Scope } from "./api.ts";
import { assetList, type ListedAsset } from "./asset-list.ts";
import type { Command } from "./cli.ts";
import type { Config } from "./config.ts";
import { absolute } from "./pictures.ts";
import { newestPicture, Refused } from "./review.ts";
import { commandIn, storeOf } from "./scope.ts";

const wrongUsage = (message: string): never => {
  throw new Refused(400, message);
};

type Row = {
  asset: string;
  kind: string;
  types: ResultType[];
  state: ListedAsset["state"];
  picture?: string;
  model?: string;
  still?: string;
  made_from?: string;
  animations?: string[];
};
type AssetList = { type: ResultType | null; kind: string | null; assets: Row[]; add_model: string };

const typeNamed = (type: string | undefined): ResultType | null => {
  if (type === undefined) return null;
  return isResultType(type) ? type : wrongUsage(`--type takes ${RESULT_TYPES.join(" or ")}`);
};

function listAssets(scope: Scope, type: ResultType | null, kind: string | null): AssetList {
  const { config } = scope;
  storeOf(scope);
  const assets = assetList(config)
    .filter((row) => (type === null || row.types.includes(type)) && (kind === null || row.kind === kind))
    .map(({ asset, kind, types, state, picture, model }) => ({
      asset,
      kind,
      types,
      state,
      ...(picture ? { picture: absolute(config, picture) } : {}),
      ...(model ? { model: absolute(config, model.model) } : {}),
      ...(model?.still ? { still: absolute(config, model.still) } : {}),
      ...(model ? { animations: model.animations } : {}),
      ...(model?.made_from ? { made_from: absolute(config, model.made_from) } : {}),
    }));
  return { type, kind, assets, add_model: commandIn(scope, "asset add-model ASSET MODEL.glb --still RENDER.png") };
}

function listLines({ type, assets, add_model }: AssetList): string {
  if (assets.length)
    return assets
      .map(({ asset, kind, types, state, model, animations }) =>
        [
          asset,
          types.join(" and ").toUpperCase(),
          kind,
          state ?? "no run",
          ...(model ? [model] : []),
          ...(animations?.length ? [`animations: ${animations.join(", ")}`] : []),
        ].join("  "),
      )
      .join("\n");
  return type === "3d" ? `no 3D model yet: a 3D stage makes one, or add a finished one with ${add_model}` : "no asset";
}

function pinnedPicture(config: Config, asset: string) {
  const path = newestPicture(config, asset);
  if (!path) return undefined;
  return { file: path.slice(asset.length + 1), sha256: sha256Of(readFileSync(fileIn(config.store, path))) };
}

function kindFor({ config }: Scope, asset: string, asked: string | undefined): string {
  const known = assetList(config).find((row) => row.asset === asset)?.kind;
  if (known && asked && known !== asked) throw new Refusal(`${asset} is of the kind ${known}, not ${asked}`);
  const kind = known || asked || wrongUsage(`${asset} is not in this project yet: name its kind with --kind`);
  if (!known && config.project) {
    const { project } = config;
    refusingInWords(() => kindOf(project, kind));
  }
  return kind;
}

type Added = {
  asset: string;
  batch: string;
  round: string;
  stage: string;
  has_picture: boolean;
  state: "waiting for you" | "queued";
  next: string;
};

const addModel: Command["run"] = async ({ args, values, scope }): Promise<Added> => {
  const { config, agentTask } = scope();
  const store = storeOf(scope());
  const [asset, model] = args as [string, string];
  const still = values.still ?? wrongUsage("asset add-model needs --still RENDER.png: the render the lists show");
  const picture = values.picture ? resolve(values.picture) : pinnedPicture(config, asset);
  const { batch, keepFiles } = await addedModelBatch(store, {
    asset,
    kind: kindFor(scope(), asset, values.kind),
    project: config.project?.name ?? config.name,
    model: resolve(model),
    still: resolve(still),
    picture,
    madeWith: values["made-with"],
    licence: values.licence,
  });
  keepFiles();
  queueBatch(store, batch, "the finished model", agentTask);
  const added = {
    asset,
    batch: batch.name,
    round: batch.round,
    stage: ADDED_MODEL_STAGE,
    has_picture: picture !== undefined,
  };
  if (isHeld(runnerLockName(store)))
    return { ...added, state: "queued", next: commandIn(scope(), `batch run ${batch.name}`) };
  const report = await runLocally(store, batch.name, (message) => console.error(`${NAME}: ${message}`), {
    startedBy: agentNamed(agentTask ?? COMMAND_LINE_AGENT),
  });
  const problem = report.failed[0]?.error ?? report.refused[0]?.reason;
  if (problem) throw new Refusal(problem);
  return {
    ...added,
    state: "waiting for you",
    next: commandIn(scope(), `review approve ${asset} ${batch.round} ${ADDED_MODEL_STAGE}`),
  };
};

export const ASSET_COMMANDS: Record<string, Command> = {
  "asset list": {
    usage: "asset list",
    help: "every asset with its kind, its state and whether it has 2D pictures, a 3D model or both, with the absolute path of its picture, model and render, and the names of the animations the model holds; --type 2d or --type 3d for one side, --kind KIND for one kind",
    run: ({ values, scope }) => listAssets(scope(), typeNamed(values.type), values.kind ?? null),
    line: listLines,
  },
  "asset add-model": {
    usage: "asset add-model ASSET MODEL.glb",
    help: "add a finished .glb made elsewhere as the 3D result of ASSET, to review like any other: --still RENDER.png is the render the lists show, --picture FILE the picture it was made from, by default the newest one the asset has, --kind KIND is needed for an asset that is not in the project yet, and --made-with TEXT and --licence TEXT record what made it and under which licence; the files are copied, and nothing is rented",
    run: addModel,
    line: ({ asset, round, state, next, has_picture }: Added) =>
      `${asset}: the model is round ${round}, ${state}${has_picture ? "" : ", with no picture linked"}\nnext: ${next}`,
  },
};
