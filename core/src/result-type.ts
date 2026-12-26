import type { AssetSteps, Step, StepFile } from "./steps.ts";

type MadeStep = Pick<Step, "kind" | "stage" | "inputs" | "outputs">;
export type MadeSteps = { runs: { steps: MadeStep[] }[]; previews?: AssetSteps["previews"] };

export const ADDED_MODEL_STAGE = "game";

export const RESULT_TYPES = ["2d", "3d"] as const;
export type ResultType = (typeof RESULT_TYPES)[number];

export const isResultType = (value: unknown): value is ResultType => RESULT_TYPES.includes(value as ResultType);

type Made = Pick<StepFile, "media">;

const isModel = ({ media }: Made) => media === "model";
const isImage = ({ media }: StepFile) => media === "image";
const stagesOf = (asset: Pick<MadeSteps, "runs">) =>
  asset.runs.flatMap((run) => run.steps).filter(({ kind }) => kind === "stage");

export const makesOrJudgesAModel = ({ inputs, outputs }: { inputs: Made[]; outputs: Made[] }): boolean =>
  outputs.some(isModel) || inputs.some(isModel);

export const modelSteps = (assets: Pick<AssetSteps, "runs">[]): Set<string> =>
  new Set(
    assets.flatMap((asset) => stagesOf(asset).flatMap((step) => (step.outputs.some(isModel) ? [step.stage] : []))),
  );

export const typeOfStage = (steps: Step[], stage: string): ResultType =>
  steps.some((step) => step.kind === "stage" && step.stage === stage && makesOrJudgesAModel(step)) ? "3d" : "2d";

export function typesOf(asset: MadeSteps): ResultType[] {
  const stages = stagesOf(asset);
  const hasModel = stages.some(({ outputs }) => outputs.some(isModel));
  const hasPicture =
    Boolean(asset.previews?.length) || stages.some((step) => step.outputs.some(isImage) && !makesOrJudgesAModel(step));
  return [...(hasPicture || !hasModel ? (["2d"] as const) : []), ...(hasModel ? (["3d"] as const) : [])];
}

export const RENDER = /^(still|preview|render)[._]/;
const FAVOURITE_RENDER = /^(still\.|preview_three_quarter\.)/;

export const isFavouriteRender = (file: string): boolean => FAVOURITE_RENDER.test(file);

export type AssetModel = { model: string; still?: string; made_from?: string };

function newestModel(asset: MadeSteps): string | undefined {
  const made = stagesOf(asset).filter(({ outputs }) => outputs.some(isModel));
  const step = made.findLast(({ stage }) => stage === ADDED_MODEL_STAGE) ?? made.at(-1);
  return step?.outputs.findLast(isModel)?.path;
}

export function modelOf(asset: MadeSteps, ofCurrentVersion: string | null): AssetModel | undefined {
  const model = ofCurrentVersion ?? newestModel(asset);
  if (model === undefined) return undefined;
  const step = stagesOf(asset).findLast(({ outputs }) => outputs.some(({ path }) => path === model));
  if (!step) return { model };
  const renders = step.outputs.filter((file) => isImage(file) && RENDER.test(file.name));
  const still = renders.find(({ name }) => isFavouriteRender(name)) ?? renders[0];
  const source = step.inputs.find((file) => isImage(file) && file.path && !RENDER.test(file.name));
  return {
    model,
    ...(still ? { still: still.path } : {}),
    ...(source ? { made_from: source.path } : {}),
  };
}
