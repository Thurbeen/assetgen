import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Origin } from "../../core/src/attached.ts";
import { addedModelBatch } from "../../core/src/added-model.ts";
import { fileIn, placeOf } from "../../core/src/bulk.ts";
import { NAME } from "../../core/src/compat.ts";
import { kindOf } from "../../core/src/project/index.ts";
import { refusingInWords } from "../../core/src/references/create.ts";
import { sha256Of } from "../../core/src/references/library.ts";
import { ADDED_MODEL_STAGE, isResultType, RESULT_TYPES, type ResultType } from "../../core/src/result-type.ts";
import { isHeld, runnerLockName } from "../../core/src/runner/lock.ts";
import { agentNamed, COMMAND_LINE_AGENT } from "../../core/src/run-starter.ts";
import { queueBatch, runLocally } from "../../core/src/runner/local.ts";
import { Refusal } from "../../core/src/runner/queue.ts";
import { ROUTES, type Scope } from "./api.ts";
import { type AssetLine, assetLine, type PlacedEntry, type PlacedTry } from "./asset-line.ts";
import { assetLineText } from "./asset-line-text.ts";
import type { ComparedStep, Comparison } from "./asset-versions.ts";
import { assetList, type ListedAsset } from "./asset-list.ts";
import type { Command } from "./cli.ts";
import { forgetFailure, makeStill } from "../../core/src/model-still.ts";
import { drawingOf, NOT_RECORDED, recordedModel } from "./model-previews.ts";
import type { Config } from "./config.ts";
import { wrongUsage } from "./input.ts";
import { absolute, located } from "./pictures.ts";
import { newestPicture } from "./review.ts";
import { commandIn, storeOf } from "./scope.ts";
import { lineSheet, type PicturePair, type Sheet, type VersionPictures, versionSheet } from "./sheet.ts";
import { assetStepsLines, type ComparisonWithSheet, comparisonLines } from "./version-lines.ts";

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

export function kindFor({ config }: Scope, asset: string, asked: string | undefined): string {
  const known = assetList(config).find((row) => row.asset === asset)?.kind;
  if (known && asked && known !== asked) throw new Refusal(`${asset} is of the kind ${known}, not ${asked}`);
  const kind = known || asked || wrongUsage(`${asset} is not in this project yet: name its kind with --kind`);
  if (!known && config.project) {
    const { project } = config;
    refusingInWords(() => kindOf(project, kind));
  }
  return kind;
}

const withPaths = <Step extends ComparedStep>(config: Config, step: Step) => ({
  ...step,
  files: step.files.map(located(config)),
});

const picturesOf = (step: ComparedStep, version: number): VersionPictures => ({
  label: `Version ${version}  ${step.label}`,
  stage: step.step,
  round: step.round,
  files: step.files.map(({ path }) => path),
});

const fileAt = (config: Config, path: string | null) =>
  path !== null && placeOf(config.store, path) !== "missing" ? absolute(config, path) : undefined;

function withTryPaths(config: Config, each: PlacedTry) {
  const [file, preview_file] = [each.path, each.preview].map((path) => fileAt(config, path));
  return { ...each, ...(file ? { file } : {}), ...(preview_file ? { preview_file } : {}) };
}

const withResultPaths = <Entry extends Pick<PlacedEntry, "results">>(config: Config, entry: Entry) => ({
  ...entry,
  results: entry.results.map((result) => ({
    ...result,
    tries: result.tries.map((each) => withTryPaths(config, each)),
  })),
});

const withLinePaths = (config: Config, { versions, attached, ...line }: AssetLine) => ({
  ...line,
  versions: versions.map((entry) => withResultPaths(config, entry)),
  attached: attached.map((entry) => ({ ...entry, made: entry.made && withResultPaths(config, entry.made) })),
});

const withPreviewPath = (config: Config, side: Comparison["a"]) => {
  const preview_file = fileAt(config, side.preview);
  return { ...side, ...(preview_file ? { preview_file } : {}) };
};

function sheetOfBoth(scope: Scope, asset: string, { a, b }: Comparison): Promise<Sheet> {
  const { versions, attached } = assetLine(scope, asset);
  const isAttached = ({ from, version }: Origin) => from === b.from && version === b.version;
  const other = attached.find(isAttached)?.made;
  const both = [
    ...versions.filter(({ version }) => version === a.version || (b.from === undefined && version === b.version)),
    ...(other ? [{ ...other, from: b.from }] : []),
  ];
  if (both.every(({ preview }) => preview === null))
    throw new Refusal(`neither Version ${a.version} nor Version ${b.version} of ${b.from ?? asset} has a preview`);
  return lineSheet(scope.config, asset, both);
}

type Asked = { asset: string; a?: string | undefined; b?: string | undefined; previewsOnly: boolean };

async function compareWithSheet(scope: Scope, { asset, a, b, previewsOnly }: Asked): Promise<ComparisonWithSheet> {
  const { config } = scope;
  const found = ROUTES["GET /api/asset-compare"](scope, { asset, a, b });
  const compared = {
    ...found,
    a: withPreviewPath(config, found.a),
    b: withPreviewPath(config, found.b),
    steps: found.steps.map((pair) => ({
      ...pair,
      a: pair.a && withPaths(config, pair.a),
      b: pair.b && withPaths(config, pair.b),
    })),
  };
  const pairs = found.steps.flatMap(({ a: left, b: right, same_record }): PicturePair[] =>
    left && right && !same_record ? [[picturesOf(left, found.a.version), picturesOf(right, found.b.version)]] : [],
  );
  const drawn = () =>
    previewsOnly || found.not_compared ? sheetOfBoth(scope, asset, found) : versionSheet(config, asset, pairs);
  try {
    return { ...compared, sheet: await drawn() };
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    return { ...compared, sheet: null, no_sheet: error.message };
  }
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
  const still =
    values.still ?? wrongUsage("asset add-model needs --still RENDER.png: a render of the model, kept with it");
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

type Stills = { made: string[]; had_one: number; without: { asset: string; why: string }[] };

async function fillStills({ config }: Scope, named: string[], isAgain: boolean): Promise<Stills> {
  const rows = assetList(config).flatMap(({ asset, model }) => (model ? [{ asset, path: model.model }] : []));
  const unknown = named.find((name) => !rows.some(({ asset }) => asset === name));
  if (unknown) throw new Refusal(`${unknown} has no 3D model in this project`);
  const wanted = named.length ? rows.filter(({ asset }) => named.includes(asset)) : rows;
  const stills: Stills = { made: [], had_one: 0, without: [] };
  for (const { asset, path } of wanted) {
    const recorded = recordedModel(config, path);
    if (recorded && isAgain) await forgetFailure(recorded.sha256);
    const drawing = recorded ? drawingOf(config, path, recorded) : { why: NOT_RECORDED };
    if ("made" in drawing) stills.had_one++;
    else {
      const why = "why" in drawing ? drawing.why : await makeStill(drawing.model);
      if (why === undefined) stills.made.push(asset);
      else stills.without.push({ asset, why });
    }
  }
  return stills;
}

export const ASSET_COMMANDS: Record<string, Command> = {
  "asset list": {
    usage: "asset list",
    help: "every asset with its kind, its state and whether it has 2D pictures, a 3D model or both, with the absolute path of its picture, model and render, and the names of the animations the model holds; --type 2d or --type 3d for one side, --kind KIND for one kind",
    run: ({ values, scope }) => listAssets(scope(), typeNamed(values.type), values.kind ?? null),
    line: listLines,
  },
  "asset steps": {
    usage: "asset steps ASSET",
    help: "what made ASSET: its versions, each with its date and the comment that led to it, and the steps of the one a person keeps, else of the newest, or of --version N, in the order they ran, with the model, its revision and licence, the settings, the place, the time and the cost of each; a fact no record holds is not recorded",
    route: "GET /api/asset-steps",
    run: ({ args: [asset], values, scope }) => {
      const report = ROUTES["GET /api/asset-steps"](scope(), { asset, version: values.version });
      return { ...report, steps: report.steps.map((step) => withPaths(scope().config, step)) };
    },
    line: assetStepsLines,
  },
  "asset versions": {
    usage: "asset versions ASSET",
    help: "every version of ASSET, oldest first: its date, its state, which one is current, why it was made and where that was said, what changed since the version it started from, its fault, what made it, and each result with the path of its file and of its preview; what no record says is null, or not recorded with --text",
    run: ({ args: [asset], scope }) => ({
      ...withLinePaths(scope().config, ROUTES["GET /api/asset-versions"](scope(), { asset })),
      sheet: commandIn(scope(), `sheet versions ${asset}`),
    }),
    line: assetLineText,
  },
  "asset compare": {
    usage: "asset compare ASSET [N] [M]",
    help: "two versions of ASSET, by default the two newest, step under step: what differs in the settings, the model, the place, the time and the cost, which steps were kept, the preview of each version, and one PNG of the pictures of the steps that ran again; with --sheet that PNG shows the two previews instead; M can be FROM-ASSET@VERSION, a result attached to ASSET, and then only the two previews are shown",
    run: ({ args: [asset, a, b], values, scope }) =>
      compareWithSheet(scope(), { asset: asset as string, a, b, previewsOnly: values.sheet ?? false }),
    line: comparisonLines,
  },
  "asset stills": {
    usage: "asset stills [ASSET...]",
    help: "make the preview of the current 3D model of every asset that has none, or of each ASSET, ahead of the page that asks for them: one at a time, on the processor of this computer and never on its GPU; a model that came with a render gets one too; the previews are kept in the cache and nothing is written in the store; a model that could not be drawn is left alone until its file changes, or tried once more with --again",
    run: ({ args, values, scope }) => {
      storeOf(scope());
      return fillStills(scope(), args, values.again ?? false);
    },
    line: ({ made, had_one, without }: Stills) =>
      [
        `${made.length} made, ${had_one} had one, ${without.length} without`,
        ...without.map(({ asset, why }) => `  ${asset}: ${why}`),
      ].join("\n"),
  },
  "asset add-model": {
    usage: "asset add-model ASSET MODEL.glb",
    help: "add a finished .glb made elsewhere as the 3D result of ASSET, to review like any other: --still RENDER.png is a render kept with the model, while the lists show the preview Thurcast draws, --picture FILE the picture it was made from, by default the current one of the asset, --kind KIND is needed for an asset that is not in the project yet, and --made-with TEXT and --licence TEXT record what made it and under which licence; the files are copied, and nothing is rented",
    run: addModel,
    line: ({ asset, state, next, has_picture }: Added) =>
      `${asset}: the model is added, ${state}${has_picture ? "" : ", with no picture linked"}\nnext: ${next}`,
  },
};
