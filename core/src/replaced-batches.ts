import { placeOf } from "./bulk.ts";
import { PREVIEW_STAGE } from "./designs.ts";
import type { StandingReport } from "./standing.ts";
import type { Step } from "./steps.ts";
import { followsThePicture } from "./two-decisions.ts";

type Run = StandingReport["assets"][number]["runs"][number];
type Kinds = Map<string, string>;
type Work = { asset: string; run: Run; left: Step[] };
type Made = { batch: string; kind: string; at: string; paths: string[] };
type IsInStore = (path: string) => boolean;

const NAMED_IN_A_STOP = /^replaced by (\S+?)[,:;.]?(?:\s|$)/i;

const stagesOf = ({ steps }: Run) => steps.filter(({ kind }) => kind === "stage");
const isMade = ({ state, outputs }: Step) => state === "done" && outputs.length > 0;

const standsOnlyForItsOwnStep = ({ stage, inputs }: Step) =>
  stage === PREVIEW_STAGE || followsThePicture(stage) || inputs.some(({ media }) => media === "model");

function kindMade(step: Step): string | undefined {
  const media = new Set(step.outputs.map((file) => file.media));
  if (media.has("model")) return "3d";
  if (!media.has("image")) return undefined;
  return standsOnlyForItsOwnStep(step) ? `pictures of ${step.stage}` : "2d";
}

function kindsOf(runs: Run[]): Kinds {
  const kinds: Kinds = new Map();
  for (const step of runs.flatMap(stagesOf)) {
    const kind = isMade(step) ? kindMade(step) : undefined;
    if (kind && kinds.get(step.stage) !== "3d") kinds.set(step.stage, kind);
  }
  return kinds;
}

const isRefused = (run: Run, { stage, refused }: Step) =>
  refused === true || run.steps.some((step) => step.kind === "gate" && step.stage === stage && step.state === "failed");

const stepsLeft = (run: Run) => stagesOf(run).filter((step) => step.state !== "done" || isRefused(run, step));

const lastTried = (steps: Step[]) =>
  steps
    .flatMap(({ ended_at, started_at }) => ended_at ?? started_at ?? [])
    .toSorted()
    .at(-1);

function refusedKindsIn(run: Run, kinds: Kinds) {
  const sentBack = stagesOf(run).filter((step) => step.asks_redo || isRefused(run, step));
  return new Set(sentBack.map(({ stage }) => kinds.get(stage)));
}

function resultsOf(runs: Run[], kinds: Kinds): Made[] {
  const made = runs.flatMap((run) => {
    const refused = refusedKindsIn(run, kinds);
    return stagesOf(run).flatMap((step) => {
      const kind = isMade(step) ? kindMade(step) : undefined;
      if (!kind || !step.ended_at) return [];
      const paths = step.outputs.map(({ path }) => path);
      return [
        { batch: run.batch, kind, at: step.ended_at, paths, counts: !refused.has(kind) && !refused.has(undefined) },
      ];
    });
  });
  const sentBack = new Set(made.filter(({ counts }) => !counts).flatMap(({ paths }) => paths));
  const seen = new Set<string>();
  return made
    .toSorted((one, other) => one.at.localeCompare(other.at))
    .filter(({ paths }) => {
      const isNew = !paths.some((path) => sentBack.has(path) || seen.has(path));
      for (const path of paths) seen.add(path);
      return isNew;
    });
}

function redoneIn({ run, left }: Work, since: string, results: Made[], kinds: Kinds, isInStore: IsInStore) {
  const own = new Set(stagesOf(run).flatMap(({ outputs }) => outputs.map(({ path }) => path)));
  const later = results.filter(
    ({ batch, at, paths }) => batch !== run.batch && at > since && !paths.some((path) => own.has(path)),
  );
  const batches: string[] = [];
  for (const [kind, steps] of Map.groupBy(left, ({ stage }) => kinds.get(stage))) {
    const made = later.filter((each) => each.kind === kind && each.paths.every(isInStore));
    const newest = made.slice(-steps.length);
    if (kind === undefined || newest.length < steps.length) return undefined;
    batches.push(...newest.map(({ batch }) => batch));
  }
  return batches;
}

function remembered(isTrue: IsInStore): IsInStore {
  const answers = new Map<string, boolean>();
  return (path) => {
    const answer = answers.get(path) ?? isTrue(path);
    answers.set(path, answer);
    return answer;
  };
}

const isFailedStep = ({ state }: Step) => state === "failed";

export type Successor = { replaced_by?: string; redone_by?: string[] };

export function successorsOf(report: StandingReport, store: string): Map<string, Successor> {
  const runs = report.assets.flatMap((asset) => asset.runs);
  const names = new Set(runs.map(({ batch }) => batch));
  const kinds = kindsOf(runs);
  const failed = new Set(runs.filter(({ steps }) => steps.some(isFailedStep)).map(({ batch }) => batch));
  const isInStore = remembered((path) => placeOf(store, path) !== "missing");
  const results = new Map(report.assets.map((asset) => [asset.id, resultsOf(asset.runs, kinds)]));
  const unfinished = report.assets
    .flatMap(({ id, runs }) => runs.map((run) => ({ asset: id, run, left: stepsLeft(run) })))
    .filter(({ run, left }) => failed.has(run.batch) && left.length > 0);
  const successors = new Map<string, Successor>();
  for (const [batch, works] of Map.groupBy(unfinished, ({ run }) => run.batch)) {
    const batchTried = lastTried(works.flatMap(({ left }) => left));
    const redone = works.map((work) => {
      const since = lastTried(work.left) ?? batchTried;
      const cannotTell =
        since === undefined || work.left.some(({ asks_redo, state }) => asks_redo && state === "queued");
      return cannotTell ? undefined : redoneIn(work, since, results.get(work.asset) ?? [], kinds, isInStore);
    });
    if (redone.every((batches) => batches !== undefined))
      successors.set(batch, { redone_by: [...new Set(redone.flat())] });
  }
  for (const { batch, stop = "" } of runs) {
    const named = NAMED_IN_A_STOP.exec(stop)?.[1];
    if (named !== undefined && named !== batch && names.has(named)) successors.set(batch, { replaced_by: named });
  }
  return successors;
}
