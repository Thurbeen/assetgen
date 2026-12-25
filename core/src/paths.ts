import type { Pipeline } from "./pipeline.ts";
import type { Starter } from "./rental/allowance.ts";
import type { Gate } from "./runner/schema.ts";
import {
  type BatchRow,
  decisionsIn,
  everyBatch,
  isFailed,
  type PlacedIn,
  rowsOf,
  type Standing,
  type StandingReport,
} from "./standing.ts";
import type { Step, StepsReport } from "./steps.ts";
import { type NodeCounts, needsOf, noStates, ranks, STATE_ORDER, stepChip } from "./workflow-graph.ts";

export type Place = "local" | "cpu" | "rented";

export type PathStep = { name: string; needs: string[]; counts: NodeCounts; gate: Gate; where: Place[] };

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
};

export type NextInRecipe = { step: string; label: string };

export type BatchPath = {
  id: string;
  label: string;
  steps: PathStep[];
  batches: PathBatch[];
  cost: number;
  approval: "by you" | "none asked";
  next?: NextInRecipe;
};

export type PathAnswers = {
  running: { jobs: number; places: Place[] };
  waitingForYou: number;
  failed: number;
  next: { batch: string; standing: Standing } | null;
  cost: { spent: number; ceiling: number | null };
};

export type PathsReport = { paths: BatchPath[]; answers: PathAnswers };

export type RunnerNow = { runnerWorks: boolean; held: Set<string> };

type Row = PlacedIn<StandingReport>;
type BatchRun = Row["run"];
type Batch = { name: string; runs: BatchRun[] };
type Seen = { rows: Row[]; standings: Map<string, BatchRow>; rentals: StepsReport["rentals"]; recipe: NextInRecipe[] };

const GATES_BY_WEIGHT: Gate[] = ["owner", "qa", "checks"];
const WAITING: Standing[] = [
  "waiting for a machine",
  "waiting for you",
  "waiting for an agent",
  "ready to start",
  "on hold",
];

const unique = <Value>(values: Value[]) => [...new Set(values)];
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
const isStage = (step: Step) => step.kind === "stage";
const placeOf = ({ placement }: Step): Place => (placement === "cpu" || placement === "rented" ? placement : "local");
const stagesOf = ({ runs }: Batch) => runs.flatMap((run) => run.steps.filter(isStage));
const stageNames = (batch: Batch) => unique(stagesOf(batch).map(({ stage }) => stage));

function withChips(report: StepsReport, recipe: Pipeline | undefined): StandingReport {
  const decidedByAnAgent = new Set(
    recipe?.stages.filter(({ kind, decides }) => kind === "gate" && decides === "agent").flatMap(({ steps }) => steps),
  );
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

function groupsOf(batches: Batch[]): Batch[][] {
  let groups: Batch[][] = [];
  for (const batch of batches) {
    const names = new Set(stageNames(batch));
    const shares = (group: Batch[]) => group.some((other) => stageNames(other).some((name) => names.has(name)));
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

function stepOf(name: string, runs: BatchRun[], rows: Row[]): PathStep {
  const uses = runs.flatMap((run) => run.steps.filter((step) => step.stage === name).map((step) => ({ run, step })));
  const stages = uses.filter(({ step }) => isStage(step));
  const counts = noStates();
  for (const row of rows.filter(({ step }) => isStage(step) && step.stage === name)) counts[jobState(row)] += 1;
  return {
    name,
    needs: unique(stages.flatMap(({ run, step }) => needsOf(run, step))),
    counts,
    gate: GATES_BY_WEIGHT.find((gate) => uses.some(({ step }) => step.gate === gate)) ?? "checks",
    where: unique(stages.map(({ step }) => placeOf(step))),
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

function batchOf(batch: Batch, { rows, standings, rentals }: Seen): PathBatch[] {
  const { name, runs } = batch;
  const row = standings.get(name);
  if (!row) return [];
  const { standing, reason, stages } = row;
  const startedBy = rentals.instances.findLast((machine) => machine.batch === name && machine.started_by)?.started_by;
  return [
    {
      name,
      standing,
      ...(reason === undefined ? {} : { reason }),
      ...stages,
      running: rows.filter(({ run, step }) => run.batch === name && isStage(step) && step.chip === "running").length,
      where: unique(stagesOf(batch).map(placeOf)),
      cost: runs[0]?.batch_cost ?? 0,
      ...(startedBy ? { started_by: startedBy } : {}),
    },
  ];
}

function pathOf(group: Batch[], seen: Seen): BatchPath {
  const { rows, recipe } = seen;
  const runs = group.flatMap((batch) => batch.runs);
  const steps = inNeedsOrder(unique(group.flatMap(stageNames)).map((name) => stepOf(name, runs, rows)));
  const batches = group.flatMap((batch) => batchOf(batch, seen));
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
    approval: steps.some(({ gate }) => gate === "owner") ? "by you" : "none asked",
    ...(next ? { next } : {}),
  };
}

const runningNow = (report: StepsReport): RunnerNow => ({
  runnerWorks: report.assets.some(({ runs }) =>
    runs.some(({ steps }) => steps.some(({ state }) => state === "running")),
  ),
  held: new Set(),
});

export function pathsOf(
  report: StepsReport,
  recipe?: Pipeline,
  { runnerWorks, held }: RunnerNow = runningNow(report),
): PathsReport {
  const shown = withChips(report, recipe);
  const rows = rowsOf(shown);
  const standings = everyBatch(shown, runnerWorks, held);
  const runsByBatch = Map.groupBy(
    shown.assets.flatMap(({ runs }) => runs),
    ({ batch }) => batch,
  );
  const seen: Seen = {
    rows,
    standings: new Map(standings.map((row) => [row.name, row])),
    rentals: report.rentals,
    recipe: (recipe?.stages ?? [])
      .filter(({ kind }) => kind !== "gate")
      .flatMap(({ steps, label }) => steps.map((step) => ({ step, label }))),
  };
  const running = runnerWorks ? rows.filter(({ step }) => isStage(step) && step.state === "running") : [];
  const forYou = decisionsIn(rows).filter((waiting) => waiting.for === "you");
  const first = standings.find(({ standing }) => WAITING.includes(standing));
  return {
    paths: groupsOf([...runsByBatch].map(([name, runs]) => ({ name, runs }))).map((group) => pathOf(group, seen)),
    answers: {
      running: { jobs: running.length, places: unique(running.map(({ step }) => placeOf(step))) },
      waitingForYou: unique(forYou.map(({ asset }) => asset)).length,
      failed: rows.filter((row) => isFailed(rows, row)).length,
      next: first ? { batch: first.name, standing: first.standing } : null,
      cost: { spent: report.rentals.spent, ceiling: report.rentals.ceiling },
    },
  };
}
