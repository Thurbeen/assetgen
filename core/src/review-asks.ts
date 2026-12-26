import { makesOrJudgesAModel, type ResultType } from "./result-type.ts";
import { mediaOf } from "./steps.ts";
import { hasItsResult } from "./version-line.ts";
import type { AssetVersion, VersionStep } from "./versions.ts";

export type StepOfRound = Pick<VersionStep, "round" | "stage">;
export type NotAsked = { version: number; by: number; why: `replaced by Version ${number}` };
export type ReviewItem = StepOfRound & { version: number | null; group: ResultType };
export type ReviewAsks = { asks: ReviewItem[]; asksNothing: (ReviewItem & NotAsked)[] };

export const isSameStep = (a: StepOfRound) => (b: StepOfRound) => a.round === b.round && a.stage === b.stage;

const filesOf = (names: string[]) => names.map((name) => ({ media: mediaOf(name) }));

const groupOf = ({ record }: VersionStep): ResultType =>
  makesOrJudgesAModel({ inputs: filesOf(Object.keys(record.inputs)), outputs: filesOf(Object.keys(record.outputs)) })
    ? "3d"
    : "2d";

type HasIt = (step: VersionStep) => boolean;

function replaces(newer: AssetVersion, older: AssetVersion, waiting: VersionStep, hasIt: HasIt): boolean {
  const before = new Set(older.steps.slice(0, older.steps.indexOf(waiting)).map(({ stage }) => stage));
  before.delete(waiting.stage);
  const ran = newer.steps.filter((step) => !step.kept);
  const madeAgain = ran.filter(({ stage }) => stage === waiting.stage);
  if (madeAgain.length) return madeAgain.some(hasIt);
  return ran.some((step) => !before.has(step.stage) && groupOf(step) === groupOf(waiting) && hasIt(step));
}

export type GatedSteps = { waiting: StepOfRound[]; settled: StepOfRound[] };

const isDecided = ({ record }: VersionStep) => record.state === "approved" || record.state === "redo";

export function whatReviewAsks(asset: string, versions: AssetVersion[], { waiting, settled }: GatedSteps): ReviewAsks {
  const hasIt = (step: VersionStep) =>
    hasItsResult(asset, step) && (isDecided(step) || [...waiting, ...settled].some(isSameStep(step)));
  const found: ReviewAsks = { asks: [], asksNothing: [] };
  for (const { round, stage } of waiting) {
    const isIt = isSameStep({ round, stage });
    const own = versions.find(({ steps }) => steps.some((step) => !step.kept && isIt(step)));
    const step = own?.steps.find(isIt);
    if (!own || !step) {
      found.asks.push({ round, stage, version: null, group: "2d" });
      continue;
    }
    const item = { round, stage, version: own.number, group: groupOf(step) };
    const asksItself = (version: AssetVersion) =>
      version.steps.some((each) => !each.kept && groupOf(each) === item.group && waiting.some(isSameStep(each)));
    const newest = versions.findLast(
      (version) => version.number > own.number && (asksItself(version) || replaces(version, own, step, hasIt)),
    );
    if (newest && !newest.steps.some(isIt))
      found.asksNothing.push({ ...item, by: newest.number, why: `replaced by Version ${newest.number}` });
    else found.asks.push(item);
  }
  return found;
}
