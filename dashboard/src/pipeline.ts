import { ContractError, parse } from "../../core/src/contract.ts";
import {
  boardOf,
  checkPipeline,
  DEFAULT_PIPELINE,
  Pipeline,
  PipelineRefused,
  pipelineFile,
  PipelineChangedElsewhere,
  pipelineOf,
  readPipelineVersions,
  savePipeline,
} from "../../core/src/pipeline.ts";
import { fileIn } from "../../core/src/bulk.ts";
import { clipsOfModel } from "../../core/src/model-clips.ts";
import { modelOf, type ResultType, typesOf } from "../../core/src/result-type.ts";
import { assertRunnerStore, Refusal } from "../../core/src/runner/queue.ts";
import { readingManifestsOnce } from "../../core/src/store.ts";
import type { Config } from "./config.ts";
import { newestPicture, Refused } from "./review.ts";
import type { AssetSteps } from "../../core/src/steps.ts";
import { reportOf } from "./steps.ts";
import { modelsInStore } from "./model-previews.ts";
import { readQueue } from "../../core/src/runner/queue.ts";

const PLACE_NAMES = {
  "local-gpu": "local GPU",
  "rented-gpu": "rented GPU",
  "local-cpu": "local CPU",
  any: "any free machine",
};

/** Templates a new pipeline can start from. Each is a starting point the editor changes freely. */
export const PIPELINE_TEMPLATES: { id: string; label: string; note: string; pipeline: Pipeline }[] = [
  { id: "rigged", label: "3D model, rigged", note: "the default", pipeline: DEFAULT_PIPELINE },
  {
    id: "static",
    label: "3D model, static prop",
    note: "the default, finished without a rig",
    pipeline: {
      name: "3D model, static prop",
      stages: DEFAULT_PIPELINE.stages.map((stage) =>
        stage.id === "finish"
          ? { ...stage, label: "Finish: retopology, bake", steps: stage.steps.filter((step) => step !== "rig") }
          : stage,
      ),
    },
  },
  {
    id: "from-concept",
    label: "From my concept art",
    note: "starts at the views: no previews, no gate 1",
    pipeline: {
      name: "From my concept art",
      stages: DEFAULT_PIPELINE.stages
        .filter((stage) => stage.id !== "previews" && stage.id !== "gate-1")
        .map((stage) => (stage.id === "batch-a" ? { ...stage, input: "asset list" } : stage)),
    },
  },
  {
    id: "images",
    label: "2D images only",
    note: "ends once the views are approved",
    pipeline: {
      name: "2D images only",
      stages: DEFAULT_PIPELINE.stages.filter((stage) => !["batch-b", "finish"].includes(stage.id)),
    },
  },
];

function knownSteps(config: Config, pipeline: Pipeline): string[] {
  const seen = new Set<string>([...DEFAULT_PIPELINE.stages, ...pipeline.stages].flatMap((stage) => stage.steps));
  for (const asset of reportOf(config).assets)
    for (const run of asset.runs) for (const step of run.steps) if (step.kind === "stage") seen.add(step.stage);
  return [...seen];
}

const isRunnerStore = (store: string) => {
  try {
    assertRunnerStore(store);
    return true;
  } catch {
    return false;
  }
};

export const defaultPipelineState = () => ({ pipeline: DEFAULT_PIPELINE, places: PLACE_NAMES });

export function pipelineState(config: Config) {
  const { pipeline, source, version } = pipelineOf(config.store, config.project);
  return {
    source,
    version,
    editable: isRunnerStore(config.store),
    file: pipelineFile(config.store),
    versions: readPipelineVersions(config.store).versions.map(({ n, at }) => ({ n, at })),
    pipeline,
    problems: checkPipeline(pipeline),
    templates: PIPELINE_TEMPLATES,
    steps: knownSteps(config, pipeline),
    places: PLACE_NAMES,
  };
}

const isVersion = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;

export function savePipelineFor(config: Config, body: unknown) {
  const { pipeline, base } = (body ?? {}) as { pipeline?: unknown; base?: unknown };
  if (pipeline === undefined || !isVersion(base))
    throw new Refused(400, "send { pipeline, base }: base is the version the pipeline was built on");
  try {
    assertRunnerStore(config.store);
    return { ...savePipeline(config.store, pipeline, { base }), problems: checkPipeline(pipeline as Pipeline) };
  } catch (error) {
    if (error instanceof Refusal) throw new Refused(409, error.message);
    if (error instanceof PipelineChangedElsewhere) throw new Refused(409, error.message, { current: error.current });
    if (error instanceof PipelineRefused || error instanceof ContractError) throw new Refused(400, error.message);
    throw error;
  }
}

/** The problems of a pipeline the editor holds, before it is saved. Writes nothing. */
export function checkDraft(body: unknown) {
  const pipeline = (body as { pipeline?: unknown } | null)?.pipeline;
  if (pipeline === undefined) throw new Refused(400, "send { pipeline }");
  try {
    return { problems: checkPipeline(parse(Pipeline, pipeline, "pipeline")) };
  } catch (error) {
    if (error instanceof ContractError) return { problems: [{ level: "error", text: error.message }] };
    throw error;
  }
}

export function currentModels(config: Config) {
  const { pipeline } = pipelineOf(config.store, config.project);
  const finishing = pipeline.stages.at(-1)?.steps ?? [];
  const { previewOf, currentModelOf } = modelsInStore(config, readQueue(config.store));
  return (asset: AssetSteps) => {
    const found = modelOf(asset, finishing, currentModelOf(asset.id));
    return found && { ...found, preview: previewOf(found.model) };
  };
}

export const board = (config: Config) => readingManifestsOnce(() => readBoard(config));

function readBoard(config: Config) {
  const { pipeline, version } = pipelineOf(config.store, config.project);
  const made = reportOf(config);
  const report = boardOf(made, pipeline);
  const assets = new Map(made.assets.map((asset) => [asset.id, asset]));
  const modelNow = currentModels(config);
  const runUrl = (asset: string, batch: string) =>
    `/p/${config.id}/activity?run=${encodeURIComponent(`${asset}|${batch}`)}`;
  return {
    version,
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
