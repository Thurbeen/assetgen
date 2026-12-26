import type { Pipeline } from "./pipeline.ts";
import type { Starter } from "./rental/allowance.ts";
import { modelSteps } from "./result-type.ts";
import type { Gate } from "./runner/schema.ts";
import {
  decisionsInEveryRun,
  everyBatch,
  firstToRead,
  isFailed,
  type PlacedIn,
  rowsOf,
  type Standing,
  type StandingReport,
} from "./standing.ts";
import type { Step, StepsReport } from "./steps.ts";
import {
  meanPercent,
  type NodeCounts,
  type NodeState,
  needsOf,
  noStates,
  ranks,
  silentSince,
  STATE_ORDER,
  stepChip,
} from "./workflow-graph.ts";

export type Place = "local" | "cpu" | "rented";

export type PathAsset = { asset: string; batch: string; state: NodeState; picture?: string };

export type PathStep = {
  name: string;
  needs: string[];
  counts: NodeCounts;
  gate: Gate;
  where: Place[];
  ran: boolean;
  shown: PathAsset[];
  blocked: string[];
  percent?: number;
  silent_since?: string;
};

export type PathFailure = { asset: string; step: string; kind: Step["kind"]; error: string; others: number };

export type PathBatch = {
  name: string;
  title?: string;
  standing: Standing;
  reason?: string;
  done: number;
  total: number;
  running: number;
  failed: number;
  where: Place[];
  cost: number;
  started_by?: Starter;
  redone?: number;
  replaced_by?: string;
  failure?: PathFailure;
};

export type NextInRecipe = { step: string; label: string };

export type BatchPath = {
  id: string;
  label: string;
  steps: PathStep[];
  batches: PathBatch[];
  cost: number;
  approval?: "by you" | "none asked";
  next?: NextInRecipe;
};

export type PathAnswers = {
  running: { jobs: number; places: Place[] };
  waitingForYou: number;
  failed: number;
  next: { batch: string; standing: Standing } | null;
  finished: { assets: number; shown: PathAsset[] };
  blocked: number;
  cost: { spent: number; ceiling: number | null };
};

export type PathsReport = { paths: BatchPath[]; answers: PathAnswers };

export type RunnerNow = { runnerWorks: boolean; held: Set<string> };

type Row = PlacedIn<StandingReport>;
type BatchRun = Row["run"];
type Job = { asset: string; run: BatchRun; later: Set<string> };
type Batch = { name: string; jobs: Job[]; runs: BatchRun[]; steps: string[] };
type Made = { modelSteps: Set<string>; batches: Set<string> };
type Seen = { rowsAtStep: Map<string, Row[]>; lines: Map<string, PathBatch>; recipe: NextInRecipe[] };

const GATES_BY_WEIGHT: Gate[] = ["owner", "qa", "checks"];
const WAITING: Standing[] = ["waiting for a machine", "waiting for you", "ready to start", "on hold"];

const ASSETS_SHOWN = 3;

const unique = <Value>(values: Value[]) => [...new Set(values)];
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
const isStage = (step: Step) => step.kind === "stage";
const placeAsked = (placement: Step["placement"]): Place | undefined =>
  placement === "auto" ? undefined : (placement ?? "local");
const didRun = ({ state, run, started_at: startedAt }: Step) =>
  state === "done" || state === "running" || run?.where !== undefined || startedAt !== undefined;

const placeItRan = (step: Step): Place | undefined => {
  if (!didRun(step)) return undefined;
  return step.run?.where?.placement ?? (step.rental ? "rented" : placeAsked(step.placement));
};

function placesOf(steps: Step[]): Place[] {
  const ran = unique(steps.flatMap((step) => placeItRan(step) ?? []));
  if (ran.length) return ran;
  const asked = unique(steps.flatMap(({ placement }) => placeAsked(placement) ?? []));
  return asked.length || !steps.length ? asked : ["local"];
}

const stagesOf = <Each extends { steps: Step[] }>(runs: Each[]) => runs.flatMap((run) => run.steps.filter(isStage));

function batchNamed([name, jobs]: [string, Job[]]): Batch {
  const runs = jobs.map(({ run }) => run);
  return { name, jobs, runs, steps: unique(stagesOf(runs).map(({ stage }) => stage)) };
}

const jobsOf = ({ assets }: StandingReport): Job[] =>
  assets.flatMap(({ id, runs }) =>
    runs.map((run, at) => ({
      asset: id,
      run,
      later: new Set(stagesOf(runs.slice(at + 1)).map(({ stage }) => stage)),
    })),
  );

function withChips(report: StepsReport): StandingReport {
  return {
    ...report,
    assets: report.assets.map((asset) => ({
      ...asset,
      runs: asset.runs.map((run) => ({
        ...run,
        steps: run.steps.map((step) => ({
          ...step,
          chip: stepChip(run, step),
        })),
      })),
    })),
  };
}

const redoneJobs = (jobs: Job[]) =>
  sum(jobs.map(({ run, later }) => stagesOf([run]).filter(({ stage }) => later.has(stage)).length));

function groupsOf(batches: Batch[]): Batch[][] {
  let groups: Batch[][] = [];
  for (const batch of batches) {
    const shares = (group: Batch[]) => group.some(({ steps }) => steps.some((name) => batch.steps.includes(name)));
    const joined = groups.filter(shares);
    const [first] = joined;
    const merged = [...joined.flat(), batch];
    groups = first
      ? groups.flatMap((group) => (group === first ? [merged] : joined.includes(group) ? [] : [group]))
      : [...groups, merged];
  }
  return groups;
}

function jobState({ run, step }: Pick<Row, "run" | "step">) {
  const here = run.steps.filter(({ stage, notAsked }) => stage === step.stage && !notAsked);
  if (here.some(({ state }) => state === "failed")) return "failed";
  const chips = here.map(({ chip }) => chip);
  return STATE_ORDER.find((state) => chips.includes(state)) ?? step.chip;
}

function whyBlocked({ run, step }: Row): string[] {
  const blocked = run.steps.find(({ stage, chip }) => stage === step.stage && chip === "blocked");
  return blocked && jobState({ run, step }) === "blocked" ? [run.stop ?? blocked.detail] : [];
}

const inOrderOfNeed = (a: PathAsset, b: PathAsset) =>
  STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state) || a.asset.localeCompare(b.asset);

const assetsIn = (rows: Row[]): PathAsset[] =>
  rows.map((row) => ({ asset: row.asset, batch: row.run.batch, state: jobState(row) })).sort(inOrderOfNeed);

const firstOfEachAsset = (assets: PathAsset[]) =>
  [...Map.groupBy(assets, ({ asset }) => asset).values()].flatMap(([first]) => first ?? []);

const firstOf = (assets: PathAsset[]) => assets.slice(0, ASSETS_SHOWN);

function stepOf(name: string, runs: BatchRun[], rows: Row[]): PathStep {
  const uses = runs.flatMap((run) => run.steps.filter((step) => step.stage === name).map((step) => ({ run, step })));
  const stages = uses.filter(({ step }) => isStage(step));
  const counts = noStates();
  for (const row of rows) counts[jobState(row)] += 1;
  const percent = meanPercent(rows.map(({ step }) => step));
  return {
    name,
    needs: unique(stages.flatMap(({ run, step }) => needsOf(run, step))),
    counts,
    gate: GATES_BY_WEIGHT.find((gate) => uses.some(({ step }) => step.gate === gate)) ?? "checks",
    where: placesOf(stages.map(({ step }) => step)),
    ran: stages.some(({ step }) => didRun(step)),
    shown: firstOf(assetsIn(rows)),
    blocked: unique(rows.flatMap(whyBlocked)),
    ...(percent === undefined ? {} : { percent }),
    ...silentSince(stages.map(({ step }) => step)),
  };
}

function inNeedsOrder(steps: PathStep[]): PathStep[] {
  const names = steps.map(({ name }) => name);
  const edges = steps.flatMap(({ name, needs }) =>
    needs.filter((need) => names.includes(need)).map((need) => ({ from: need, to: name })),
  );
  const rank = ranks(names, edges);
  return steps.toSorted((a, b) => (rank.get(a.name) ?? 0) - (rank.get(b.name) ?? 0));
}

function failureOf(failed: Row[]): { failure?: PathFailure } {
  const [first] = failed;
  if (!first) return {};
  const { asset, step } = first;
  const error = step.error ?? step.detail;
  return { failure: { asset, step: step.stage, kind: step.kind, error, others: failed.length - 1 } };
}

const REPLACED_BY = /^replaced by (\S+?)[,:;.]?(?:\s|$)/i;

function madeIn({ assets }: StandingReport): Made {
  return {
    modelSteps: modelSteps(assets),
    batches: new Set(assets.flatMap(({ runs }) => runs.map(({ batch }) => batch))),
  };
}

function replacementOf({ asset, run, step }: Row, { assets }: StandingReport, { modelSteps: models }: Made) {
  const runs = assets.find(({ id }) => id === asset)?.runs ?? [];
  const isSameKind = ({ stage, outputs, state }: Step) =>
    state === "done" && outputs.length > 0 && models.has(stage) === models.has(step.stage);
  return runs.slice(runs.indexOf(run) + 1).findLast((later) => stagesOf([later]).some(isSameKind))?.batch;
}

function replacedBy(batch: Batch, failed: Row[], report: StandingReport, made: Made): { replaced_by?: string } {
  const named = REPLACED_BY.exec(batch.runs[0]?.stop ?? "")?.[1];
  if (named !== undefined && made.batches.has(named)) return { replaced_by: named };
  const replacements = failed.map((row) => replacementOf(row, report, made));
  const [first] = replacements;
  return first !== undefined && replacements.every(Boolean) ? { replaced_by: first } : {};
}

function lineOf(
  batch: Batch,
  { report, failed, now, made }: { report: StandingReport; failed: Row[]; now: RunnerNow; made: Made },
): PathBatch[] {
  const { name, runs, jobs } = batch;
  const alone = { ...report, assets: jobs.map(({ asset, run }) => ({ id: asset, runs: [run] })) };
  const [row] = everyBatch(alone, now.runnerWorks, now.held);
  if (!row) return [];
  const redone = redoneJobs(jobs);
  const failedHere = failed.filter(({ run }) => run.batch === name);
  const { standing, reason, stages, title } = row;
  const machines = report.rentals.instances;
  const startedBy = machines.findLast((machine) => machine.batch === name && machine.started_by)?.started_by;
  const running = stagesOf(runs).filter(({ state }) => state === "running").length;
  return [
    {
      name,
      ...(title === undefined ? {} : { title }),
      standing,
      ...(reason === undefined ? {} : { reason }),
      ...stages,
      running: now.runnerWorks ? running : 0,
      where: placesOf(stagesOf(runs)),
      cost: runs[0]?.batch_cost ?? 0,
      ...(startedBy ? { started_by: startedBy } : {}),
      ...(redone > 0 ? { redone } : {}),
      ...replacedBy(batch, failedHere, report, made),
      ...failureOf(failedHere),
    },
  ];
}

function labelOf(names: string[], batchNames: string): string {
  const [first = batchNames] = names;
  return names.length > 1 ? `${first} to ${names.at(-1)} (${names.length} steps)` : first;
}

function pathOf(group: Batch[], { rowsAtStep, lines, recipe }: Seen): BatchPath {
  const runs = group.flatMap((batch) => batch.runs);
  const steps = inNeedsOrder(
    unique(group.flatMap(({ steps }) => steps)).map((name) => stepOf(name, runs, rowsAtStep.get(name) ?? [])),
  );
  const batches = group.flatMap(({ name }) => lines.get(name) ?? []);
  const [first] = steps;
  const names = steps.map(({ name }) => name);
  const reached = recipe.findLastIndex(({ step }) => names.includes(step));
  const next = reached < 0 ? undefined : recipe[reached + 1];
  const batchNames = group.map(({ name }) => name).join(", ");
  return {
    id: first?.name ?? `batch/${batchNames}`,
    label: labelOf(names, batchNames),
    steps,
    batches,
    cost: sum(batches.map(({ cost }) => cost)),
    ...(first ? { approval: steps.some(({ gate }) => gate === "owner") ? "by you" : "none asked" } : {}),
    ...(next ? { next } : {}),
  };
}

export function assetsAtSteps(report: StepsReport, names: string[]): PathAsset[] {
  const rows = rowsOf(withChips(report)).filter(({ step }) => isStage(step) && names.includes(step.stage));
  return firstOfEachAsset(assetsIn(rows));
}

export const countAtSteps = ({ assets }: StepsReport, names: string[]) =>
  assets.filter(({ runs }) => stagesOf(runs).some(({ stage }) => names.includes(stage))).length;

const runningNow = (report: StepsReport): RunnerNow => ({
  runnerWorks: report.assets.some(({ runs }) =>
    runs.some(({ steps }) => steps.some(({ state }) => state === "running")),
  ),
  held: new Set(),
});

export function pathsOf(report: StepsReport, recipe?: Pipeline, now: RunnerNow = runningNow(report)): PathsReport {
  const shown = withChips(report);
  const rows = rowsOf(shown);
  const stageRows = rows.filter(({ step }) => isStage(step));
  const batches = [...Map.groupBy(jobsOf(shown), ({ run }) => run.batch)].map(batchNamed);
  const failed = rows.filter((row) => isFailed(rows, row));
  const made = madeIn(shown);
  const lines = batches.flatMap((batch) => lineOf(batch, { report: shown, failed, now, made }));
  const seen: Seen = {
    lines: new Map(lines.map((line) => [line.name, line])),
    rowsAtStep: Map.groupBy(stageRows, ({ step }) => step.stage),
    recipe: (recipe?.stages ?? [])
      .filter(({ kind }) => kind !== "gate")
      .flatMap(({ steps, label }) => steps.map((step) => ({ step, label }))),
  };
  const running = now.runnerWorks ? stageRows.filter(({ step }) => step.state === "running") : [];
  const forYou = decisionsInEveryRun(shown).filter((waiting) => waiting.for === "you");
  const paths = groupsOf(batches).map((group) => pathOf(group, seen));
  const steps = paths.flatMap((path) => path.steps);
  const needed = new Set(steps.flatMap(({ needs }) => needs));
  const atAnEnd = assetsIn(stageRows.filter(({ step }) => !needed.has(step.stage)));
  const finished = [...Map.groupBy(atAnEnd, ({ asset }) => asset).values()].flatMap((ends) =>
    ends.every(({ state }) => state === "done") ? ends.slice(0, 1) : [],
  );
  const blocked = assetsIn(stageRows).filter(({ state }) => state === "blocked");
  const [first] = lines.filter(({ standing }) => WAITING.includes(standing)).sort(firstToRead);
  return {
    paths,
    answers: {
      running: { jobs: running.length, places: placesOf(running.map(({ step }) => step)) },
      waitingForYou: unique(forYou.map(({ asset }) => asset)).length,
      failed: failed.length,
      next: first ? { batch: first.name, standing: first.standing } : null,
      finished: { assets: finished.length, shown: firstOf(finished) },
      blocked: unique(blocked.map(({ asset }) => asset)).length,
      cost: { spent: report.rentals.spent, ceiling: report.rentals.ceiling },
    },
  };
}
