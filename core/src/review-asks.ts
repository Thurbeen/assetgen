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
    | `asked after Version ${number}, which you keep`
    | `covered by the 3D approval of Version ${number}`
    | `a later picture of Version ${number} is the one to decide`
    | typeof NOT_CONTINUED;
} & Partial<Record<"next" | "because", string>>;
export type Continuation = { next: string } | { because: string };
export const isNotContinued = ({ why }: Pick<NotAsked, "why">) => why === NOT_CONTINUED;
export type ReviewItem = StepOfRound & { version: number | null; group: ResultType; gate?: "qa"; asKept?: true };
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

const replacedBy = (by: number) => ({ by, why: `replaced by Version ${by}` as const });
const askedAfter = (by: number) => ({ by, why: `asked after Version ${by}, which you keep` as const });

function keptFirst(found: ReviewAsks, askedIfNewest: ReviewItem[], kept: AssetVersion): ReviewAsks {
  const isKept = (item: ReviewItem) => kept.steps.some(isSameStep(item));
  const replaced = found.asksNothing.filter(({ by, why }) => why === replacedBy(by).why);
  const stillOpen = [...found.asks, ...replaced];
  const first = askedIfNewest.filter((item) => item.gate !== "qa" && isKept(item) && stillOpen.some(isSameStep(item)));
  const isFirst = (item: ReviewItem) => item.gate !== "qa" && first.some(isSameStep(item));
  const groups = new Set(first.map(({ group }) => group));
  const isAfter = (item: ReviewItem): item is ReviewItem & { version: number } =>
    item.gate !== "qa" && item.version !== null && !isFirst(item) && groups.has(item.group);
  const after = found.asks.filter(isAfter);
  const nextOf = (group: ResultType) =>
    Math.max(...after.filter((item) => item.group === group).map(({ version }) => version));
  return {
    asks: [
      ...first.map((item) => ({ ...item, asKept: true as const })),
      ...found.asks.filter((item) => !isFirst(item) && !isAfter(item)),
    ],
    asksNothing: [
      ...found.asksNothing.filter((item) => !isFirst(item)),
      ...after.map((item) => {
        const next = nextOf(item.group);
        return { ...item, ...(item.version === next ? askedAfter(kept.number) : replacedBy(next)) };
      }),
    ],
  };
}

export function whatReviewAsks(
  asset: string,
  versions: AssetVersion[],
  undecided: UndecidedSteps,
  keptNumber?: number,
): ReviewAsks {
  const found = whatTheNewestAsks(asset, versions, undecided);
  const kept = versions.find(({ number }) => number === keptNumber);
  if (!kept) return found;
  const upToKept = versions.filter(({ number }) => number <= kept.number);
  return keptFirst(found, whatTheNewestAsks(asset, upToKept, undecided).asks, kept);
}

function whatTheNewestAsks(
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
    else if (newest && !newest.steps.some(isIt)) found.asksNothing.push({ ...item, ...replacedBy(newest.number) });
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
