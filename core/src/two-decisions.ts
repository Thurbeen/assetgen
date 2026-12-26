import { designsIn, PREVIEW_STAGE } from "./designs.ts";
import type { StageRecord } from "./documents.ts";
import { mediaOf } from "./media.ts";
import type { Gate } from "./runner/schema.ts";
import { GATE_2_STAGE, SHAPE_STAGE, TEXTURE_STAGE, WINNER_STAGE } from "./seeds.ts";
import type { AssetVersion, VersionStep } from "./versions.ts";

export type StepOfRound = Pick<VersionStep, "round" | "stage">;
export type GateOf = (step: Pick<VersionStep, "round" | "stage" | "record">) => Gate;

const VIEW_STAGES = new Set(["views", "views-draw"]);
const CHOICES = new Set([GATE_2_STAGE, WINNER_STAGE]);
const MAKES_A_MODEL = new Set([SHAPE_STAGE, TEXTURE_STAGE, "retopo", "bake", "rig", "game"]);
const MASK = /(?:^|-)masks?(?:-|$)|^badge-scale$/;

const names = (files: Record<string, string>, media: ReturnType<typeof mediaOf>) =>
  Object.keys(files).some((file) => mediaOf(file) === media);

export const makesAModel = ({ outputs }: Pick<StageRecord, "outputs">) => names(outputs, "model");
const isIn3d = (record: StageRecord) => makesAModel(record) || names(record.inputs, "model");
const isOwnStep = ({ params }: StageRecord) => Array.isArray(params.command);
const hasResult = ({ record }: VersionStep) => Object.keys(record.outputs).length > 0;

const followsThePicture = (stage: string) => VIEW_STAGES.has(stage) || CHOICES.has(stage) || MASK.test(stage);

export const isAPicture = (stage: string, record: StageRecord) => !followsThePicture(stage) && !isIn3d(record);

export const willMakeAModel = (stage: string) => MAKES_A_MODEL.has(stage);

export const isAPlainPicture = (stage: string, record: StageRecord) => isAPicture(stage, record) && !isOwnStep(record);

const isUndecided = ({ record }: VersionStep) => record.state === "checked" || record.state === "qa-passed";

const asksForAPick = (step: VersionStep) =>
  step.stage === PREVIEW_STAGE && isUndecided(step) && designsIn(Object.keys(step.record.outputs)) > 1;

export function pictureOf({ steps }: AssetVersion, gateOf: GateOf): VersionStep | undefined {
  const made = steps.filter(hasResult);
  const pictures = made.filter(
    (step) =>
      isAPicture(step.stage, step.record) &&
      gateOf(step) === "owner" &&
      (!isOwnStep(step.record) || step === made.at(-1)),
  );
  return pictures.findLast(asksForAPick) ?? pictures.at(-1);
}

export const modelOf = ({ steps }: AssetVersion): VersionStep | undefined =>
  steps.findLast(({ kept, record }) => !kept && makesAModel(record));

export const isSameStep = (a: StepOfRound) => (b: StepOfRound) => a.round === b.round && a.stage === b.stage;

export const modelThatAsks = ({ steps }: AssetVersion, gateOf: GateOf): VersionStep | undefined =>
  steps.findLast((step) => !step.kept && makesAModel(step.record) && gateOf(step) === "owner");

export const resultIn3d = (version: AssetVersion, gateOf: GateOf): VersionStep | undefined =>
  modelThatAsks(version, gateOf) ?? modelOf(version);

const startOf = ({ record }: VersionStep) => Date.parse(record.run?.started_at ?? "");

function isDrawnAfter(picture: VersionStep, model: VersionStep, { steps }: AssetVersion): boolean {
  const [drawn, made] = [startOf(picture), startOf(model)];
  return Number.isNaN(drawn - made)
    ? steps.findIndex(isSameStep(picture)) > steps.findIndex(isSameStep(model))
    : drawn > made;
}

const settles = (version: AssetVersion, approvedIn3d: StepOfRound[], picture: VersionStep) =>
  version.steps.some(
    (step) => !step.kept && approvedIn3d.some(isSameStep(step)) && !isDrawnAfter(picture, step, version),
  );

export function coveringVersion(
  versions: AssetVersion[],
  approvedIn3d: StepOfRound[],
  picture: StepOfRound,
): number | undefined {
  for (const { number, steps } of versions) {
    const drawn = steps.find((step) => !step.kept && isSameStep(picture)(step));
    if (drawn)
      return versions.find((version) => version.number >= number && settles(version, approvedIn3d, drawn))?.number;
  }
  return undefined;
}

export const isCoveredInItsVersion = (
  versions: AssetVersion[],
  approvedIn3d: StepOfRound[],
  picture: StepOfRound,
): boolean =>
  versions.some((version) =>
    version.steps.some((step) => isSameStep(picture)(step) && settles(version, approvedIn3d, step)),
  );
