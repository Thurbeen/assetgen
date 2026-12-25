import type { Pipeline } from "./pipeline.ts";
import type { Starter } from "./rental/allowance.ts";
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
  stagesAnAgentDecides,
} from "./standing.ts";
import type { Step, StepsReport } from "./steps.ts";
import {
  meanPercent,
  type NodeCounts,
  type NodeState,
  needsOf,
  noStates,
  ranks,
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
  shown: PathAsset[];
  percent?: number;
};

export type PathBatch = {
  name: string;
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
type Seen = { rowsAtStep: Map<string, Row[]>; lines: Map<string, PathBatch>; recipe: NextInRecipe[] };

const GATES_BY_WEIGHT: Gate[] = ["owner", "qa", "checks"];
const WAITING: Standing[] = [
  "waiting for a machine",
  "waiting for you",
  "waiting for an agent",
  "ready to start",
  "on hold",
];

const ASSETS_SHOWN = 3;

const unique = <Value>(values: Value[]) => [...new Set(values)];
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
const isStage = (step: Step) => step.kind === "stage";
const placeOf = ({ placement }: Step): Place => (placement === "cpu" || placement === "rented" ? placement : "local");
const stagesOf = (runs: BatchRun[]) => runs.flatMap((run) => run.steps.filter(isStage));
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

function withChips(report: StepsReport, recipe: Pipeline | undefined): StandingReport {
  const decidedByAnAgent = stagesAnAgentDecides(recipe);
  return {
    ...report,
    assets: report.assets.map((asset) => ({
      ...asset,
      runs: asset.runs.map((run) => ({
        ...run,
        steps: run.steps.map((step) => ({
          ...step,
          chip: stepChip(run, step),
          ...(step.kind === "gate" && decidedByAnAgent.has(step.stage) ? { decides: "agent" } : {}),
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

function jobState({ run, step }: Row) {
  const chips = run.steps.filter(({ stage }) => stage === step.stage).map(({ chip }) => chip);
  return STATE_ORDER.find((state) => chips.includes(state)) ?? step.chip;
}

const inOrderOfNeed = (a: PathAsset, b: PathAsset) =>
  STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state) || a.asset.localeCompare(b.asset);

const assetsIn = (rows: Row[]): PathAsset[] =>
  rows.map((row) => ({ asset: row.asset, batch: row.run.batch, state: jobState(row) })).sort(inOrderOfNeed);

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
    where: unique(stages.map(({ step }) => placeOf(step))),
    shown: firstOf(assetsIn(rows)),
    ...(percent === undefined ? {} : { percent }),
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

function lineOf({ name, runs, jobs }: Batch, report: StandingReport, now: RunnerNow): PathBatch[] {
  const alone = { ...report, assets: jobs.map(({ asset, run }) => ({ id: asset, runs: [run] })) };
  const [row] = everyBatch(alone, now.runnerWorks, now.held);
  if (!row) return [];
  const redone = redoneJobs(jobs);
  const { standing, reason, stages } = row;
  const machines = report.rentals.instances;
  const startedBy = machines.findLast((machine) => machine.batch === name && machine.started_by)?.started_by;
  const running = stagesOf(runs).filter(({ state }) => state === "running").length;
  return [
    {
      name,
      standing,
      ...(reason === undefined ? {} : { reason }),
      ...stages,
      running: now.runnerWorks ? running : 0,
      where: unique(stagesOf(runs).map(placeOf)),
      cost: runs[0]?.batch_cost ?? 0,
      ...(startedBy ? { started_by: startedBy } : {}),
      ...(redone > 0 ? { redone } : {}),
    },
  ];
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
    label: recipe.find(({ step }) => step === first?.name)?.label ?? (names.join(", ") || batchNames),
    steps,
    batches,
    cost: sum(batches.map(({ cost }) => cost)),
    ...(first ? { approval: steps.some(({ gate }) => gate === "owner") ? "by you" : "none asked" } : {}),
    ...(next ? { next } : {}),
  };
}

const runningNow = (report: StepsReport): RunnerNow => ({
  runnerWorks: report.assets.some(({ runs }) =>
    runs.some(({ steps }) => steps.some(({ state }) => state === "running")),
  ),
  held: new Set(),
});

export function pathsOf(report: StepsReport, recipe?: Pipeline, now: RunnerNow = runningNow(report)): PathsReport {
  const shown = withChips(report, recipe);
  const rows = rowsOf(shown);
  const stageRows = rows.filter(({ step }) => isStage(step));
  const batches = [...Map.groupBy(jobsOf(shown), ({ run }) => run.batch)].map(batchNamed);
  const lines = batches.flatMap((batch) => lineOf(batch, shown, now));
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
  const lastSteps = new Set(paths.map(({ steps }) => steps.at(-1)?.name));
  const atTheEnd = assetsIn(stageRows.filter(({ step }) => lastSteps.has(step.stage)));
  const finished = [
    ...new Map(atTheEnd.filter(({ state }) => state === "done").map((each) => [each.asset, each])).values(),
  ];
  const blocked = assetsIn(stageRows).filter(({ state }) => state === "blocked");
  const [first] = lines.filter(({ standing }) => WAITING.includes(standing)).sort(firstToRead);
  return {
    paths,
    answers: {
      running: { jobs: running.length, places: unique(running.map(({ step }) => placeOf(step))) },
      waitingForYou: unique(forYou.map(({ asset }) => asset)).length,
      failed: rows.filter((row) => isFailed(rows, row)).length,
      next: first ? { batch: first.name, standing: first.standing } : null,
      finished: { assets: finished.length, shown: firstOf(finished) },
      blocked: unique(blocked.map(({ asset }) => asset)).length,
      cost: { spent: report.rentals.spent, ceiling: report.rentals.ceiling },
    },
  };
}
