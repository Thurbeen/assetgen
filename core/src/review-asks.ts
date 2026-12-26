import { makesOrJudgesAModel, type ResultType } from "./result-type.ts";
import { mediaOf } from "./steps.ts";
import type { Gate } from "./runner/schema.ts";
import { coveringVersion } from "./two-decisions.ts";
import { hasItsResult } from "./version-line.ts";
import type { AssetVersion, VersionStep } from "./versions.ts";

export type StepOfRound = Pick<VersionStep, "round" | "stage">;
export const NOT_CONTINUED = "nothing asked, not continued";
export type NotAsked = {
  version: number;
  by: number;
  why:
    | `replaced by Version ${number}`
    | `covered by the 3D approval of Version ${number}`
    | `a later picture of Version ${number} is the one to decide`
    | typeof NOT_CONTINUED;
} & Partial<Record<"next" | "because", string>>;
export type Continuation = { next: string } | { because: string };
export const isNotContinued = ({ why }: Pick<NotAsked, "why">) => why === NOT_CONTINUED;
export type ReviewItem = StepOfRound & { version: number | null; group: ResultType; gate?: "qa" };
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

export type Undecided = StepOfRound & { gate?: Gate; isAnEarlierPicture?: true; goesOn?: Continuation };
export type UndecidedSteps = {
  waiting: Undecided[];
  settled: StepOfRound[];
  approvedIn3d: StepOfRound[];
  chosen?: StepOfRound[];
};

const isDecided = ({ record }: VersionStep) => record.state === "approved" || record.state === "redo";

export function whatReviewAsks(
  asset: string,
  versions: AssetVersion[],
  { waiting, settled, approvedIn3d, chosen = [] }: UndecidedSteps,
): ReviewAsks {
  const askable = waiting.filter(({ goesOn }) => goesOn === undefined);
  const coveredBy = (step: VersionStep) =>
    groupOf(step) === "2d" ? coveringVersion(versions, approvedIn3d, step) : undefined;
  const hasIt = (step: VersionStep) =>
    hasItsResult(asset, step) &&
    ((isDecided(step) && !chosen.some(isSameStep(step))) || [...askable, ...settled].some(isSameStep(step)));
  const found: ReviewAsks = { asks: [], asksNothing: [] };
  for (const { round, stage, gate, isAnEarlierPicture, goesOn } of waiting) {
    const isIt = isSameStep({ round, stage });
    const forQa = gate === "qa" ? { gate } : {};
    const own = versions.find(({ steps }) => steps.some((step) => !step.kept && isIt(step)));
    const step = own?.steps.find(isIt);
    if (!own || !step) {
      found.asks.push({ round, stage, version: null, group: "2d", ...forQa });
      continue;
    }
    const item = { round, stage, version: own.number, group: groupOf(step), ...forQa };
    const standsForIt = (each: VersionStep) => gate === "qa" || coveredBy(each) === undefined;
    const asksItself = (version: AssetVersion) =>
      version.steps.some(
        (each) => !each.kept && groupOf(each) === item.group && askable.some(isSameStep(each)) && standsForIt(each),
      );
    const replacesIt = (each: VersionStep) => hasIt(each) && standsForIt(each);
    const newest = versions.findLast(
      (version) => version.number > own.number && (asksItself(version) || replaces(version, own, step, replacesIt)),
    );
    const covering = gate === "qa" ? undefined : coveredBy(step);
    if (covering !== undefined)
      found.asksNothing.push({ ...item, by: covering, why: `covered by the 3D approval of Version ${covering}` });
    else if (newest && !newest.steps.some(isIt))
      found.asksNothing.push({ ...item, by: newest.number, why: `replaced by Version ${newest.number}` });
    else if (goesOn) found.asksNothing.push({ ...item, by: own.number, why: NOT_CONTINUED, ...goesOn });
    else if (isAnEarlierPicture)
      found.asksNothing.push({
        ...item,
        by: own.number,
        why: `a later picture of Version ${own.number} is the one to decide`,
      });
    else found.asks.push(item);
  }
  return found;
}
