import { placeOf } from "./bulk.ts";
import { type AssetPictures, NO_PICTURES } from "./current-picture.ts";
import { ADDED_MODEL_STAGE, RENDER } from "./result-type.ts";
import type { Run, Step } from "./steps.ts";

const NAMED_IN_A_STOP = /^replaced by (\S+?)[,:;.]?(?:\s|$)/i;

export const stagesOf = ({ steps }: Run) => steps.filter(({ kind }) => kind === "stage");
const isModel = ({ outputs }: Step) => outputs.some(({ media }) => media === "model");
export const lastTried = (steps: Step[]) =>
  steps
    .flatMap(({ ended_at, started_at }) => ended_at ?? started_at ?? [])
    .toSorted()
    .at(-1);

const endedAtAnUnknownTime = ({ state, started_at, ended_at }: Step) =>
  (state === "failed" || state === "stopped") && !started_at && !ended_at;

export const isAccepted = (run: Run, { stage, state, outputs, refused }: Step) =>
  state === "done" &&
  outputs.length > 0 &&
  !refused &&
  !run.steps.some((step) => step.kind === "gate" && step.stage === stage && step.state === "failed");

const pathsOfRun = (run: Run) => stagesOf(run).flatMap(({ outputs }) => outputs.map(({ path }) => path));

const isLost = (store: string, { outputs }: Step) => outputs.some(({ path }) => placeOf(store, path) === "missing");

type IsAfter = (step: Step, run: Run) => boolean;

function finishedAlone(run: Run, runs: Run[], isAfter: IsAfter, store: string): boolean {
  const steps = stagesOf(run);
  const paths = pathsOfRun(run);
  const elsewhere = new Set(runs.filter((other) => other !== run).flatMap(pathsOfRun));
  return (
    steps.every((step) => isAccepted(run, step) && isAfter(step, run)) &&
    paths.every((path) => !elsewhere.has(path) && placeOf(store, path) !== "missing")
  );
}

export const picturesTaken = ({ inputs }: Step): string[] =>
  inputs.flatMap(({ media, name, sha256 }) => (media === "image" && !RENDER.test(name) ? [sha256] : []));

function picturesBehind(step: Step, run: Run, runs: Run[]): Set<string> {
  const pictures = new Set<string>();
  const reached = new Set([step]);
  for (const each of reached) {
    for (const picture of picturesTaken(each)) pictures.add(picture);
    const taken = new Set(each.inputs.map(({ sha256 }) => sha256));
    const makers = runs.flatMap(stagesOf).filter(({ outputs }) => outputs.some(({ sha256 }) => taken.has(sha256)));
    const before = each === step ? stagesOf(run).filter(({ stage }) => step.needs?.includes(stage)) : [];
    for (const maker of [...makers, ...before]) reached.add(maker);
  }
  return pictures;
}

export type Later = { batch: string; step: Step };
export type Outcome = "made" | "in doubt" | "to make";
type PicturesCompared = "the same" | "related" | "another" | "of no version" | "unknown";
export type Judged = {
  asset: string;
  missing: Step;
  outcome: Outcome;
  later?: Later;
  pictures?: PicturesCompared;
  takesTheCurrent?: boolean;
  isLost?: boolean;
};
export type Successor = { replaced_by?: string; redone_by?: string[]; maybe_by?: string[] };
export type Known = {
  picturesOf?: (asset: string) => AssetPictures;
  wasReleased?: (batch: string) => boolean;
  firstRefusedAMachineAt?: (batch: string, stage: string) => string | undefined;
};
type AssetRuns = { id: string; runs: Run[] };

const meets = (some: Iterable<string>, others: Iterable<string>) => {
  const known = new Set(others);
  return [...some].some((each) => known.has(each));
};

const isAlike = (one: Set<string>, other: Set<string>) =>
  one.size === other.size && [...one].every((each) => other.has(each));

function judgeRun(
  { id: asset, runs }: AssetRuns,
  run: Run,
  {
    store,
    batchTried,
    firstRefusedAt,
    makesNoModel,
    drawn,
  }: {
    store: string;
    batchTried: string | undefined;
    firstRefusedAt: (step: Step) => string | undefined;
    makesNoModel: (stage: string) => boolean;
    drawn: AssetPictures;
  },
): Judged[] {
  const left = stagesOf(run).filter((step) => !isAccepted(run, step));
  if (left.some(endedAtAnUnknownTime)) return left.map((missing) => ({ asset, missing, outcome: "to make" }));
  const firstRefused = left.flatMap((step) => firstRefusedAt(step) ?? []).toSorted()[0];
  const since = lastTried(left) ?? batchTried ?? firstRefused;
  const at = runs.indexOf(run);
  const isAfter: IsAfter = ({ ended_at }, other) =>
    since === undefined ? runs.indexOf(other) > at : (ended_at ?? "") > since;
  const others = runs.filter(({ batch }) => batch !== run.batch);
  const own = new Set(pathsOfRun(run));
  const models = others.flatMap((other) =>
    stagesOf(other)
      .filter((step) => isModel(step) && isAccepted(other, step) && isAfter(step, other))
      .filter(({ outputs }) => outputs.every(({ path }) => !own.has(path)))
      .map((step) => ({ batch: other.batch, step, run: other })),
  );
  const finished = others.filter((other) => !other.stop && finishedAlone(other, runs, isAfter, store));
  const used = new Set<Step>();
  const makers = new Map<Step, Later>();
  const isMissing = (step: Step) => !step.asks_redo && !makers.has(step);
  for (const missing of left.filter(isMissing)) {
    const maker = finished.findLast((other) => stagesOf(other).some(({ stage }) => stage === missing.stage));
    const step = maker && stagesOf(maker).find(({ stage }) => stage === missing.stage);
    if (!maker || !step) continue;
    makers.set(missing, { batch: maker.batch, step });
    used.add(step);
  }
  const waitsOnlyForWhatWasNotMade = ({ needs = [] }: Step): boolean =>
    needs.every((need) => left.some((step) => step.stage === need && waitsOnlyForWhatWasNotMade(step)));
  const isTheSameWork = (missing: Step, { work }: Step) => {
    if (missing.work?.files) return missing.work.files === work?.files;
    return (
      missing.work?.chain !== undefined && missing.work.chain === work?.chain && waitsOnlyForWhatWasNotMade(missing)
    );
  };
  const lostLater = (missing: Step): Later | undefined =>
    others
      .flatMap((other) => stagesOf(other).map((step) => ({ batch: other.batch, step, run: other })))
      .findLast(
        ({ step, run: other }) =>
          step.stage === missing.stage && isAccepted(other, step) && isAfter(step, other) && isLost(store, step),
      );
  const wasAddedForIt = (missing: Step, step: Step) =>
    step.stage === ADDED_MODEL_STAGE && meets(picturesTaken(step), picturesTaken(missing));
  for (const isIt of [isTheSameWork, wasAddedForIt])
    for (const missing of left.filter(isMissing)) {
      if (makesNoModel(missing.stage)) continue;
      const maker = models.findLast(
        (each) => finished.includes(each.run) && !used.has(each.step) && isIt(missing, each.step),
      );
      if (!maker) continue;
      makers.set(missing, { batch: maker.batch, step: maker.step });
      used.add(maker.step);
    }
  return left.map((missing): Judged => {
    const maker = makers.get(missing);
    if (maker) return { asset, missing, outcome: "made", later: maker };
    const lost = missing.asks_redo ? undefined : lostLater(missing);
    if (lost)
      return { asset, missing, outcome: "in doubt", later: { batch: lost.batch, step: lost.step }, isLost: true };
    const unused = models.filter(({ step }) => !used.has(step));
    const placeInItsBatch = left.length === stagesOf(run).length ? left.indexOf(missing) : undefined;
    const alike = unused.filter(({ step, run: other }) => stagesOf(other).indexOf(step) === placeInItsBatch);
    const newest = alike.at(-1) ?? unused.at(-1);
    if (!newest || makesNoModel(missing.stage)) return { asset, missing, outcome: "to make" };
    const wanted = picturesBehind(missing, run, runs);
    const takesTheCurrent = meets(wanted, drawn.current);
    const behind = models.map(({ step, run: other }) => picturesBehind(step, other, runs));
    const isOfAnother = (pictures: Set<string>) =>
      meets(pictures, drawn.ofOtherVersions) && !meets(pictures, drawn.besideIt);
    const isPlain = missing.asks_redo || (takesTheCurrent && behind.every(isOfAnother));
    const pictures = picturesBehind(newest.step, newest.run, runs);
    const comparedPictures = (): PicturesCompared => {
      if (!pictures.size || !wanted.size) return "unknown";
      if (meets(picturesTaken(newest.step), picturesTaken(missing)) || isAlike(pictures, wanted)) return "the same";
      if (meets(pictures, wanted) || meets(pictures, drawn.besideIt)) return "related";
      return meets(pictures, drawn.ofOtherVersions) ? "another" : "of no version";
    };
    return {
      asset,
      missing,
      outcome: isPlain ? "to make" : "in doubt",
      later: { batch: newest.batch, step: newest.step },
      pictures: comparedPictures(),
      takesTheCurrent,
      isLost: isLost(store, newest.step),
    };
  });
}

function whatARunWouldStart(run: Run): (step: Step) => boolean {
  const left = stagesOf(run).filter((step) => !isAccepted(run, step));
  const isStuck = (step: Step): boolean =>
    !step.asks_redo &&
    (step.state === "done" ||
      (step.needs ?? []).some((need) => left.some((other) => other.stage === need && isStuck(other))));
  return (step) => !isStuck(step);
}

const mayBeStarted = (runs: Run[], { wasReleased = () => false, firstRefusedAMachineAt = () => undefined }: Known) =>
  runs.some(
    (run) =>
      run.stop !== undefined ||
      run.state === "stopped" ||
      wasReleased(run.batch) ||
      run.steps.some(({ state }) => state === "failed" || state === "stopped") ||
      stagesOf(run).some(
        (step) => !isAccepted(run, step) && firstRefusedAMachineAt(run.batch, step.stage) !== undefined,
      ),
  );

const batchesOf = (judged: Judged[], outcomes: Outcome[]) => [
  ...new Set(judged.flatMap(({ outcome, later }) => (later && outcomes.includes(outcome) ? [later.batch] : []))),
];

function successorOf(judged: Judged[]): Successor | undefined {
  if (!judged.length || judged.some(({ outcome }) => outcome === "to make")) return undefined;
  return judged.every(({ outcome }) => outcome === "made")
    ? { redone_by: batchesOf(judged, ["made"]) }
    : { maybe_by: batchesOf(judged, ["in doubt", "made"]) };
}

export type LaterWorkFound = { successors: Map<string, Successor>; judged: Map<string, Judged[]> };

export function judgeBatches({ assets }: { assets: AssetRuns[] }, store: string, known: Known = {}): LaterWorkFound {
  const all = assets.flatMap(({ runs }) => runs);
  const made = Map.groupBy(
    all.flatMap(stagesOf).filter(({ outputs }) => outputs.length > 0),
    ({ stage }) => stage,
  );
  const makesNoModel = (stage: string) => made.has(stage) && !made.get(stage)?.some(isModel);
  const successors = new Map<string, Successor>();
  const judged = new Map<string, Judged[]>();
  for (const [batch, runsOfBatch] of Map.groupBy(all, (run) => run.batch)) {
    if (!mayBeStarted(runsOfBatch, known)) continue;
    const batchTried = lastTried(runsOfBatch.flatMap((run) => stagesOf(run).filter((step) => !isAccepted(run, step))));
    const jobs = assets.flatMap((asset) =>
      asset.runs
        .filter((run) => run.batch === batch)
        .flatMap((run) => {
          const wouldStart = whatARunWouldStart(run);
          return judgeRun(asset, run, {
            store,
            batchTried,
            firstRefusedAt: ({ stage }) => known.firstRefusedAMachineAt?.(batch, stage),
            makesNoModel,
            drawn: known.picturesOf?.(asset.id) ?? NO_PICTURES,
          }).map((job) => ({ ...job, wouldStart: wouldStart(job.missing) }));
        }),
    );
    const startable = jobs.filter(({ wouldStart }) => wouldStart);
    const counted = startable.length ? startable : jobs;
    judged.set(batch, counted);
    const successor = successorOf(counted);
    if (successor) successors.set(batch, successor);
  }
  const names = new Set(all.map(({ batch }) => batch));
  for (const { batch, stop = "" } of all) {
    const named = NAMED_IN_A_STOP.exec(stop)?.[1];
    if (named !== undefined && named !== batch && names.has(named)) successors.set(batch, { replaced_by: named });
  }
  return { successors, judged };
}

export const successorsOf = (report: { assets: AssetRuns[] }, store: string, known?: Known): Map<string, Successor> =>
  judgeBatches(report, store, known).successors;
