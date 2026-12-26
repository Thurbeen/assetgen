import { makesOrJudgesAModel, type ResultType } from "./result-type.ts";
import { needsAPick } from "./needs-a-pick.ts";
import { mediaOf } from "./steps.ts";
import type { Gate } from "./runner/schema.ts";
import { recordedSource } from "./source-picture.ts";
import { coveringVersion, isCoveredInItsVersion, isSameStep, type StepOfRound } from "./two-decisions.ts";
import { hasItsResult } from "./version-line.ts";
import type { AssetVersion, VersionStep } from "./versions.ts";

export { isSameStep, type StepOfRound };
export const NOT_CONTINUED = "nothing asked, not continued";
export type NotAsked = {
  version: number;
  by: number;
  why:
    | `replaced by Version ${number}`
    | `asked after Version ${number}, which you keep`
    | `covered by the 3D approval of Version ${number}`
    | `a later picture of Version ${number} is the one to decide`
    | `decided with the 3D result of Version ${number}`
    | "file missing"
    | typeof NOT_CONTINUED;
} & Partial<Record<"next" | "because", string>>;
export type Continuation = { next: string } | { because: string };
export const isNotContinued = ({ why }: Pick<NotAsked, "why">) => why === NOT_CONTINUED;
export type PictureDecidedToo = StepOfRound & { void?: string };
export type DecidedToo = PictureDecidedToo & { approves: boolean };
export type ReviewItem = StepOfRound & {
  version: number | null;
  group: ResultType;
  gate?: "qa";
  asKept?: true;
  picture?: PictureDecidedToo;
  settles?: PictureDecidedToo[];
};
export const alsoDecides = ({ approves, stage, round, void: why }: DecidedToo): string =>
  `also ${approves ? "approves" : "settles"} ${stage} of ${round}${why ? ` (${why})` : ""}`;
export const decidedToo = ({ picture, settles = [] }: Pick<ReviewItem, "picture" | "settles">): DecidedToo[] => [
  ...(picture ? [{ ...picture, approves: true }] : []),
  ...settles.map((step) => ({ ...step, approves: false })),
];
export type ReviewAsks = { asks: ReviewItem[]; asksNothing: (ReviewItem & NotAsked)[] };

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

export type Undecided = StepOfRound & { gate?: Gate; isAnEarlierPicture?: true; goesOn?: Continuation; void?: string };
export type UndecidedSteps = {
  waiting: Undecided[];
  settled: StepOfRound[];
  approvedIn3d: StepOfRound[];
  chosen?: StepOfRound[];
  withoutFiles?: StepOfRound[];
};

const isDecided = ({ record }: VersionStep) => record.state === "approved" || record.state === "redo";

const replacedBy = (by: number) => ({ by, why: `replaced by Version ${by}` as const });
const decidedWith = (by: number) => ({ by, why: `decided with the 3D result of Version ${by}` as const });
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

const needsItsOwnAnswer = ({ stage, record }: VersionStep) => needsAPick({ stage, outputs: record.outputs });

function isMadeFrom(versions: AssetVersion[], model: StepOfRound, picture: StepOfRound): boolean {
  const steps = versions.flatMap((version) => version.steps);
  const drawn = steps.find(isSameStep(picture));
  if (!drawn || needsItsOwnAnswer(drawn)) return false;
  const record = steps.find(isSameStep(model))?.record;
  const source = record && recordedSource(record);
  return source ? isSameStep(source)(picture) : isCoveredInItsVersion(versions, [model], picture);
}

function withoutTheMissing({ asks, asksNothing }: ReviewAsks, withoutFiles: StepOfRound[]): ReviewAsks {
  const isMissing = (item: ReviewItem) => item.version !== null && withoutFiles.some(isSameStep(item));
  const missing = asks.filter(isMissing).flatMap((item) => {
    const { version } = item;
    return version === null ? [] : [{ ...item, version, by: version, why: "file missing" as const }];
  });
  return { asks: asks.filter((item) => !isMissing(item)), asksNothing: [...asksNothing, ...missing] };
}

function decidedTogether(found: ReviewAsks, versions: AssetVersion[], waiting: Undecided[]): ReviewAsks {
  const forQa = waiting.filter(({ gate }) => gate === "qa");
  const isForAPerson = (item: ReviewItem) => !forQa.some(isSameStep(item));
  const model = found.asks.find((item) => item.group === "3d" && isForAPerson(item));
  const picture = found.asks.find((item) => item.group === "2d" && isForAPerson(item));
  if (!model || picture?.version == null || !isMadeFrom(versions, model, picture)) return found;
  const by = coveringVersion(versions, [model], picture);
  if (by === undefined) return found;
  const { round, stage, version } = picture;
  const voided = waiting.find(isSameStep(picture))?.void;
  const itsPicture = { round, stage, ...(voided ? { void: voided } : {}) };
  return {
    asks: found.asks.flatMap((item) => {
      if (item === picture) return [];
      return item === model ? [{ ...item, picture: itsPicture }] : [item];
    }),
    asksNothing: [...found.asksNothing, { ...picture, version, ...decidedWith(by) }],
  };
}

function sayingWhatItSettles(
  { asks, asksNothing }: ReviewAsks,
  versions: AssetVersion[],
  waiting: Undecided[],
): ReviewAsks {
  const beforeTheResult = waiting.filter(({ goesOn }) => goesOn !== undefined);
  const isAskedLater = ({ by, why }: NotAsked) => why === "file missing" || why === askedAfter(by).why;
  const isAResultToDecide = (item: ReviewItem & NotAsked) =>
    item.why !== "file missing" && !beforeTheResult.some(isSameStep(item));
  const isWithItsModel = ({ by, why }: NotAsked) => why === decidedWith(by).why;
  const undecided = [...asks, ...asksNothing.filter(isAskedLater)];
  const undecidedForAnother = [...undecided, ...asksNothing.filter(isWithItsModel)];
  const isSettledBy = (model: ReviewItem) => (item: ReviewItem) =>
    item.group === "2d" && item.gate !== "qa" && coveringVersion(versions, [model], item) !== undefined;
  const settledWith = (model: ReviewItem, open: ReviewItem[]) =>
    model.group === "3d" && model.gate !== "qa"
      ? open.filter(isSettledBy(model)).map(({ round, stage }) => ({ round, stage }))
      : [];
  const withWhatItSettles =
    (open: ReviewItem[]) =>
    <Item extends ReviewItem>(item: Item): Item => {
      const settles = settledWith(item, open);
      return settles.length ? { ...item, settles } : item;
    };
  return {
    asks: asks.map(withWhatItSettles(undecided)),
    asksNothing: asksNothing.map((item) =>
      isAResultToDecide(item) ? withWhatItSettles(undecidedForAnother)(item) : item,
    ),
  };
}

export function whatReviewAsks(
  asset: string,
  versions: AssetVersion[],
  undecided: UndecidedSteps,
  keptNumber?: number,
): ReviewAsks {
  const newest = whatTheNewestAsks(asset, versions, undecided);
  const kept = versions.find(({ number }) => number === keptNumber);
  const upToKept = versions.filter(({ number }) => kept && number <= kept.number);
  const found = kept ? keptFirst(newest, whatTheNewestAsks(asset, upToKept, undecided).asks, kept) : newest;
  return sayingWhatItSettles(decidedTogether(found, versions, undecided.waiting), versions, undecided.waiting);
}

function whatTheNewestAsks(
  asset: string,
  versions: AssetVersion[],
  { waiting, settled, approvedIn3d, chosen = [], withoutFiles = [] }: UndecidedSteps,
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
  return withoutTheMissing(found, withoutFiles);
}
