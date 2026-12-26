import { placeOf } from "./bulk.ts";
import { type AssetPictures, NO_PICTURES } from "./current-picture.ts";
import { ADDED_MODEL_STAGE, RENDER } from "./result-type.ts";
import {
  endedAtAnUnknownTime,
  type FinishedBy,
  finishedElsewhere,
  isAccepted,
  isModel,
  lastTried,
  pathsOfRun,
  stagesOf,
} from "./finished-elsewhere.ts";
import { waysToPair } from "./pairings.ts";
import type { Run, Step } from "./steps.ts";

const isLost = (store: string, { outputs }: Step) => outputs.some(({ path }) => placeOf(store, path) === "missing");

type IsAfter = (step: Step, run: Run) => boolean;

function finishedAfter(run: Run, runs: Run[], isAfter: IsAfter, store: string): boolean {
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
  isOfferedInAnyCase?: true;
};
export type Successor = FinishedBy & { maybe_by?: string[] };
export type Known = {
  picturesOf?: (asset: string) => AssetPictures;
  wasReleased?: (batch: string) => boolean;
  wouldStart?: (batch: string, asset: string, stage: string) => boolean;
  firstRefusedAMachineAt?: (batch: string, stage: string) => string | undefined;
};
type AssetRuns = { id: string; runs: Run[] };

const meets = (some: Iterable<string>, others: Iterable<string>) => {
  const known = new Set(others);
  return [...some].some((each) => known.has(each));
};

const isARedoAskedForSince = ({ asks_redo }: Step) => asks_redo === true;

function comesOnlyFromOtherVersions(step: Step, runs: Run[], drawn: AssetPictures, seen = new Set([step])): boolean {
  const taken = step.stage === ADDED_MODEL_STAGE ? picturesTaken(step) : step.inputs.map(({ sha256 }) => sha256);
  const isOfAnother = (sha256: string) => {
    if (drawn.besideIt.includes(sha256) || drawn.ofOtherVersions.includes(sha256))
      return !drawn.besideIt.includes(sha256);
    const makers = runs.flatMap(stagesOf).filter(({ outputs }) => outputs.some((file) => file.sha256 === sha256));
    return (
      makers.length > 0 &&
      makers.every(
        (maker) => !seen.has(maker) && comesOnlyFromOtherVersions(maker, runs, drawn, new Set([...seen, maker])),
      )
    );
  };
  return taken.length > 0 && taken.every(isOfAnother);
}

const takesAnOlderPicture = (missing: Step, { ofOtherVersions }: AssetPictures) =>
  meets(picturesTaken(missing), ofOtherVersions);

function comparedPictures(missing: Step, later: Step, drawn: AssetPictures): PicturesCompared {
  const [own, pictures] = [picturesTaken(missing), picturesTaken(later)];
  if (!pictures.length || !own.length) return "unknown";
  if (meets(pictures, own)) return "the same";
  if (meets(pictures, drawn.besideIt)) return meets(own, drawn.besideIt) ? "related" : "another";
  return meets(pictures, drawn.ofOtherVersions) ? "another" : "of no version";
}

type LaterResult = Later & { run: Run };

const newestFirst = (one: LaterResult, other: LaterResult) =>
  (other.step.ended_at ?? "").localeCompare(one.step.ended_at ?? "") || other.batch.localeCompare(one.batch);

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
  const lastOwnTry = lastTried(stagesOf(run)) ?? "";
  const refusedSince = firstRefused && firstRefused < lastOwnTry ? lastOwnTry : firstRefused;
  const since = lastTried(left) ?? batchTried ?? refusedSince;
  const at = runs.indexOf(run);
  const isAfter: IsAfter = ({ ended_at }, other) =>
    since === undefined ? runs.indexOf(other) > at : (ended_at ?? "") > since;
  const others = runs.filter(({ batch }) => batch !== run.batch);
  const own = new Set(pathsOfRun(run));
  const results: LaterResult[] = others
    .flatMap((other) => stagesOf(other).map((step) => ({ batch: other.batch, step, run: other })))
    .toSorted(newestFirst);
  const isAcceptedSince = ({ step, run: other }: LaterResult) => isAccepted(other, step) && isAfter(step, other);
  const models = results.filter(({ step }) => isModel(step) && step.outputs.every(({ path }) => !own.has(path)));
  const modelsNotKnownToBeEarlier = models.filter(
    ({ step, run: other }) => step.ended_at === undefined || isAfter(step, other),
  );
  const finished = results.filter(({ run: other }) => !other.stop && finishedAfter(other, runs, isAfter, store));
  const finishedModels = finished.filter(({ step }) => isModel(step));

  const waitsOnlyForWhatWasNotMade = ({ needs = [] }: Step): boolean =>
    needs.every((need) => left.some((step) => step.stage === need && waitsOnlyForWhatWasNotMade(step)));
  const isTheSameWork = (missing: Step, { work }: Step) => {
    if (missing.work?.files) return missing.work.files === work?.files;
    return (
      missing.work?.chain !== undefined && missing.work.chain === work?.chain && waitsOnlyForWhatWasNotMade(missing)
    );
  };
  const wasAddedForIt = (missing: Step, step: Step) =>
    step.stage === ADDED_MODEL_STAGE && meets(picturesTaken(step), picturesTaken(missing));
  const resultsThatFit = (missing: Step): LaterResult[] => {
    if (isARedoAskedForSince(missing)) return [];
    const named = finished.filter(({ step }) => step.stage === missing.stage);
    if (makesNoModel(missing.stage)) return named;
    const alike = finishedModels.filter(({ step }) => isTheSameWork(missing, step) || wasAddedForIt(missing, step));
    return [...new Set([...named, ...alike])];
  };
  const fitting = new Map(left.map((missing) => [missing, resultsThatFit(missing)]));
  const ways = waysToPair(left, (missing) => fitting.get(missing) ?? []);

  const takesOnlyTheCurrent = (missing: Step) =>
    meets(picturesTaken(missing), drawn.current) && !takesAnOlderPicture(missing, drawn);
  const isOfOtherVersions = ({ step }: LaterResult) => comesOnlyFromOtherVersions(step, runs, drawn);
  const resultsThatMayBe = (missing: Step): LaterResult[] => {
    const lost = results.filter(
      (each) => each.step.stage === missing.stage && isAcceptedSince(each) && isLost(store, each.step),
    );
    if (makesNoModel(missing.stage)) return lost;
    const unlike = modelsNotKnownToBeEarlier.filter(
      (each) => isAccepted(each.run, each.step) && !(takesOnlyTheCurrent(missing) && isOfOtherVersions(each)),
    );
    return [...new Set([...lost, ...unlike])];
  };
  const placeInItsBatch = (missing: Step) => (left.length === stagesOf(run).length ? left.indexOf(missing) : undefined);
  const likeliest = (missing: Step, among: LaterResult[]) =>
    among.find(({ step, run: other }) => stagesOf(other).indexOf(step) === placeInItsBatch(missing)) ?? among[0];
  const compared = (missing: Step, { batch, step }: LaterResult) => ({
    later: { batch, step },
    pictures: comparedPictures(missing, step, drawn),
    takesTheCurrent: meets(picturesTaken(missing), drawn.current),
    isLost: isLost(store, step),
  });

  return left.map((missing): Judged => {
    const maker = ways.pairs.get(missing);
    if (maker && ways.isServedInEveryWay(missing))
      return { asset, missing, outcome: "made", later: { batch: maker.batch, step: maker.step } };
    const isARedo = isARedoAskedForSince(missing);
    const mayBeIt = isARedo
      ? []
      : [...(fitting.get(missing) ?? []), ...resultsThatMayBe(missing).filter(ways.isLeftOverInSomeWay)];
    const doubt = likeliest(missing, mayBeIt);
    if (doubt) return { asset, missing, outcome: "in doubt", ...compared(missing, doubt) };
    const others = makesNoModel(missing.stage)
      ? []
      : models.filter((each) => isAcceptedSince(each) && ways.isLeftOverInSomeWay(each));
    const other = likeliest(missing, others);
    const onlyOtherVersionsCameLater =
      other !== undefined && takesOnlyTheCurrent(missing) && modelsNotKnownToBeEarlier.every(isOfOtherVersions);
    return {
      asset,
      missing,
      outcome: "to make",
      ...(isARedo || onlyOtherVersionsCameLater ? { isOfferedInAnyCase: true } : {}),
      ...(other ? compared(missing, other) : {}),
    };
  });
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

export function neverOfferedAgainstTheFirstRule(job: Judged, runs: Run[], finishedBy: string[] | undefined): Judged {
  if (!finishedBy || job.outcome !== "to make" || job.isOfferedInAnyCase) return job;
  if (job.later) return { ...job, outcome: "in doubt" };
  const maker = runs.findLast(({ batch }) => finishedBy.includes(batch));
  const step = maker && (stagesOf(maker).find(({ stage }) => stage === job.missing.stage) ?? stagesOf(maker).at(-1));
  return { ...job, outcome: "in doubt", ...(maker && step ? { later: { batch: maker.batch, step } } : {}) };
}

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
  const finished = finishedElsewhere({ assets }, store);
  const successors = new Map<string, Successor>();
  const judged = new Map<string, Judged[]>();
  for (const [batch, runsOfBatch] of Map.groupBy(all, (run) => run.batch)) {
    if (!mayBeStarted(runsOfBatch, known)) continue;
    const batchTried = lastTried(runsOfBatch.flatMap((run) => stagesOf(run).filter((step) => !isAccepted(run, step))));
    const jobs = assets.flatMap((asset) =>
      asset.runs
        .filter((run) => run.batch === batch)
        .flatMap((run) =>
          judgeRun(asset, run, {
            store,
            batchTried,
            firstRefusedAt: ({ stage }) => known.firstRefusedAMachineAt?.(batch, stage),
            makesNoModel,
            drawn: known.picturesOf?.(asset.id) ?? NO_PICTURES,
          })
            .map((job) => neverOfferedAgainstTheFirstRule(job, asset.runs, finished.get(batch)?.redone_by))
            .map((job) => ({
              ...job,
              counts:
                isARedoAskedForSince(job.missing) || (known.wouldStart?.(batch, asset.id, job.missing.stage) ?? true),
            })),
        ),
    );
    const left = jobs.filter(({ counts }) => counts);
    const counted = left.length ? left : jobs;
    judged.set(batch, counted);
    const successor = successorOf(counted);
    if (successor) successors.set(batch, successor);
  }
  for (const [batch, { replaced_by }] of finished) if (replaced_by) successors.set(batch, { replaced_by });
  return { successors, judged };
}

export const successorsOf = (report: { assets: AssetRuns[] }, store: string, known?: Known): Map<string, Successor> =>
  judgeBatches(report, store, known).successors;
