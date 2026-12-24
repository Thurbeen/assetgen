import { envVar } from "../../core/src/compat.ts";
import { ContractError } from "../../core/src/contract.ts";
import { usd } from "../../core/src/estimate.ts";
import { overCeiling } from "../../core/src/rental/budget.ts";
import { type DryRun, dryRun, type PlannedRental } from "../../core/src/rental/dry-run.ts";
import { rentedGroupOf } from "../../core/src/rental/provisioner.ts";
import { agentCapOf } from "../../core/src/rental/settings.ts";
import { rentalsReport } from "../../core/src/rentals-report.ts";
import { GPU_LOCK_NAME, isHeld, runnerLockName } from "../../core/src/runner/lock.ts";
import { applyReviews, entryProblems, loadManifests, planBatch, readReviews } from "../../core/src/runner/plan.ts";
import { assertRunnerStore, Refusal, stagesHeldAfter } from "../../core/src/runner/queue.ts";
import type { Batch, QueueEntry } from "../../core/src/runner/schema.ts";
import { executorOf, queueAsRun } from "../../core/src/runner/stage-settings.ts";
import type { Scope } from "./api.ts";
import type { PlannedStage } from "./runs.ts";
import { commandIn, storeOf } from "./scope.ts";

type StageToStart = PlannedStage & { batch: string };

export type DryRunReport = {
  dry_run: true;
  batch: string | null;
  jobs: number;
  stages: StageToStart[];
  rentals: PlannedRental[];
  projected_cost: number;
  spent: number;
  ceiling: number | null;
  agent_cap: number;
  rentals_on: boolean;
  problems: string[];
  would_refuse: string | null;
};

type Labels = Record<string, string>;
type BatchPlan = { stages: StageToStart[]; rentals: PlannedRental[]; problems: string[]; usesTheGpu: boolean };

const PLACES = {
  cpu: "on this machine's CPU",
  auto: "on this machine's GPU or a rented one",
  local: "on this machine's GPU",
};

const placeOf = (batch: Batch, stage: string) =>
  executorOf(batch.stages.find((each) => each.stage === stage) as Batch["stages"][number]).place;

function stagesToStart(store: string, entry: QueueEntry, labels: Labels): StageToStart[] {
  const { batch } = entry;
  const manifests = loadManifests(store, [entry]);
  const { decisions } = applyReviews(store, manifests, readReviews(store));
  const held = stagesHeldAfter(batch);
  const runnable = planBatch(store, batch, manifests, decisions).filter(
    (plan) => plan.kind === "runnable" && !held.has(plan.stage),
  );
  return batch.stages.flatMap(({ stage }) => {
    const assets = [...new Set(runnable.filter((plan) => plan.stage === stage).map((plan) => plan.asset))];
    if (assets.length === 0) return [];
    const place = placeOf(batch, stage);
    const where =
      place === "rented" ? `on a rented ${rentedGroupOf(batch, stage)?.spec.gpu_type ?? "GPU"}` : PLACES[place];
    return [{ batch: batch.name, stage, label: labels[stage] ?? stage, assets, where }];
  });
}

function rentalOf(store: string, name: string): Pick<DryRun, "rentals" | "would_refuse"> {
  try {
    return dryRun(store, name).report;
  } catch (error) {
    if (!(error instanceof Refusal || error instanceof ContractError)) throw error;
    return { rentals: [], would_refuse: error.message };
  }
}

function planOf(store: string, entry: QueueEntry, labels: Labels): BatchPlan {
  const { batch } = entry;
  const refusals = entryProblems(store, batch);
  const { rentals, would_refuse: rentalRefusal } = rentalOf(store, batch.name);
  if (refusals.length)
    return {
      stages: [],
      rentals,
      problems: [`batch ${batch.name} is refused: ${refusals.join("; ")}`],
      usesTheGpu: false,
    };
  const starts = stagesToStart(store, entry, labels).filter(
    ({ stage }) => !rentalRefusal || placeOf(batch, stage) !== "rented",
  );
  return {
    stages: starts,
    rentals,
    problems: rentalRefusal ? [`batch ${batch.name} rents nothing: ${rentalRefusal}`] : [],
    usesTheGpu: starts.some(({ stage }) => ["local", "auto"].includes(placeOf(batch, stage))),
  };
}

function entriesOf(scope: Scope, store: string, only: string | undefined): QueueEntry[] {
  const entries = queueAsRun(store);
  if (only === undefined) return entries.filter(({ state }) => state !== "stopped");
  const named = entries.filter(({ batch }) => batch.name === only);
  if (named.length === 0)
    throw new Refusal(`no batch named ${only} is in the queue: ${commandIn(scope, "batch list")} shows the batches`);
  return named;
}

const stoppedText = (scope: Scope, { batch: { name }, stop }: QueueEntry) =>
  `batch ${name} is stopped (${stop?.reason ?? "by a person"}): ${commandIn(scope, `batch resume ${name}`)} releases it`;

const GPU_IS_HELD = "another program holds this machine's GPU: a job that needs it waits until it is free";
const RUNNER_WORKS = "another runner is working on this store: wait for it to end";

export function dryRunOf(scope: Scope, only?: string): DryRunReport {
  const store = storeOf(scope);
  assertRunnerStore(store);
  const entries = entriesOf(scope, store, only);
  const plans = entries.map((entry) => planOf(store, entry, scope.config.steps.labels));
  const stopped = entries.filter(({ state }) => state === "stopped").map((entry) => stoppedText(scope, entry));
  const stages = stopped.length ? [] : plans.flatMap((plan) => plan.stages);
  const rentals = plans.flatMap((plan) => plan.rentals);
  const projected = rentals.reduce((sum, rental) => sum + rental.projected_cost, 0);
  const { spent, ceiling, enabled } = rentalsReport(store);
  const overTogether = enabled && ceiling !== null && rentals.length > 1 && overCeiling({ ceiling, spent, projected });
  const gpuIsHeld = plans.some((plan) => plan.usesTheGpu) && isHeld(envVar(process.env, "GPU_LOCK") || GPU_LOCK_NAME);
  const problems = [
    ...plans.flatMap((plan) => plan.problems),
    ...(overTogether ? [`the rented batches together: ${overTogether}`] : []),
    ...(gpuIsHeld ? [GPU_IS_HELD] : []),
  ];
  const nothingStarts =
    only === undefined ? "no job in the queue can start now" : `no job of batch ${only} can start now`;
  const idle = stages.length ? null : (stopped[0] ?? problems[0] ?? nothingStarts);
  return {
    dry_run: true,
    batch: only ?? null,
    jobs: stages.reduce((sum, { assets }) => sum + assets.length, 0),
    stages,
    rentals,
    projected_cost: projected,
    spent,
    ceiling,
    agent_cap: agentCapOf(store),
    rentals_on: enabled,
    problems,
    would_refuse: isHeld(runnerLockName(store)) ? RUNNER_WORKS : idle,
  };
}

const HEADING_WIDTH = 14;
const row = (heading: string, text: string) => `${heading.padEnd(HEADING_WIDTH)}${text}`;

const rentalRow = ({ gpu_type, gpu_count, batch, jobs, stages, projected_cost, max_cost }: PlannedRental) =>
  row(
    "would rent",
    `${gpu_count > 1 ? `${gpu_count} × ` : ""}${gpu_type} for ${batch}: ${jobs} jobs of ${stages.join(", ")}, about ${usd(projected_cost)}, ${max_cost === null ? "no batch limit" : `batch limit ${usd(max_cost)}`}`,
  );

export function dryRunLines(plan: DryRunReport): string[] {
  return [
    ...plan.stages.map(({ label, assets, where }) => row("would start", `${label}: ${assets.join(", ")}, ${where}`)),
    ...plan.rentals.map(rentalRow),
    row(
      "spend",
      `${usd(plan.spent)} spent, ${plan.ceiling === null ? "no ceiling" : `ceiling ${usd(plan.ceiling)}`}, agent cap ${usd(plan.agent_cap)} per run, rentals ${plan.rentals_on ? "on" : "off"}`,
    ),
    ...(plan.would_refuse ? [row("would refuse", plan.would_refuse)] : []),
    ...plan.problems.filter((problem) => problem !== plan.would_refuse).map((problem) => row("problem", problem)),
    "dry run: nothing was rented, started or written",
  ];
}
