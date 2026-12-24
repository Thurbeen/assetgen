import { envVar } from "../../core/src/compat.ts";
import { ContractError } from "../../core/src/contract.ts";
import { usd } from "../../core/src/estimate.ts";
import { batchLimitName, overCeiling, projectedSeconds, usd as exactUsd } from "../../core/src/rental/budget.ts";
import { dryRun, type PlannedRental } from "../../core/src/rental/dry-run.ts";
import { plansOfGroup, rentedGroupOf, rentedGroupsOf } from "../../core/src/rental/provisioner.ts";
import type { RentalSettings } from "../../core/src/rental/schema.ts";
import { agentCapOf, missingSetting, readSettings } from "../../core/src/rental/settings.ts";
import { accountOfRecord, orderedAccounts } from "../../core/src/rental/accounts.ts";
import { costOfSeconds, readInstances, spent, spentByGroup, spentIn } from "../../core/src/rental/ledger.ts";
import { rentalsReport } from "../../core/src/rentals-report.ts";
import { GPU_LOCK_NAME, isHeld, runnerLockName } from "../../core/src/runner/lock.ts";
import {
  applyReviews,
  entryProblems,
  loadManifests,
  planBatch,
  readReviews,
  type StagePlan,
} from "../../core/src/runner/plan.ts";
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
type BatchPlan = {
  stages: StageToStart[];
  rentals: PlannedRental[];
  fitting: PlannedRental[];
  problems: string[];
  usesTheGpu: boolean;
};

const PLACES = {
  cpu: "on this machine's CPU",
  auto: "on this machine's GPU or a rented one",
  local: "on this machine's GPU",
};

const placeOf = (batch: Batch, stage: string) =>
  executorOf(batch.stages.find((each) => each.stage === stage) as Batch["stages"][number]).place;

const isStopped = (plan: StagePlan) => plan.kind === "runnable" && plan.previous?.state === "stopped";

function plansOf(store: string, entry: QueueEntry): StagePlan[] {
  const manifests = loadManifests(store, [entry]);
  const { decisions } = applyReviews(store, manifests, readReviews(store));
  const held = stagesHeldAfter(entry.batch);
  return planBatch(store, entry.batch, manifests, decisions).filter((plan) => !held.has(plan.stage));
}

function stagesToStart(batch: Batch, plans: StagePlan[], labels: Labels): StageToStart[] {
  const runnable = plans.filter((plan) => plan.kind === "runnable" && !isStopped(plan));
  return batch.stages.flatMap(({ stage }) => {
    const assets = [...new Set(runnable.filter((plan) => plan.stage === stage).map((plan) => plan.asset))];
    if (assets.length === 0) return [];
    const place = placeOf(batch, stage);
    const where =
      place === "rented" ? `on a rented ${rentedGroupOf(batch, stage)?.spec.gpu_type ?? "GPU"}` : PLACES[place];
    return [{ batch: batch.name, stage, label: labels[stage] ?? stage, assets, where }];
  });
}

function rentalsOf(store: string, name: string): { rentals: PlannedRental[]; unpriced?: string } {
  try {
    return { rentals: dryRun(store, name).report.rentals };
  } catch (error) {
    if (!(error instanceof Refusal || error instanceof ContractError)) throw error;
    return { rentals: [], unpriced: error.message };
  }
}

function withoutStoppedJobs(batch: Batch, plans: StagePlan[], rental: PlannedRental): PlannedRental[] {
  const group = rentedGroupsOf(batch).find(({ worker }) => worker === rental.worker);
  const jobs = rental.jobs - (group ? plansOfGroup(group, plans).filter(isStopped).length : 0);
  if (!group || jobs === rental.jobs) return [rental];
  if (jobs === 0) return [];
  const seconds = projectedSeconds(group.spec, jobs);
  const cost = costOfSeconds(rental.price_per_hour * rental.gpu_count, seconds);
  return [{ ...rental, jobs, projected_seconds: seconds, projected_cost: cost }];
}

function accountsRefuse(store: string, settings: RentalSettings, cost: number, named: string | undefined) {
  const accounts = orderedAccounts(settings).filter(({ id, enabled }) =>
    named === undefined ? enabled : id === named,
  );
  if (accounts.length === 0)
    return named ? `no account ${named} is in rentals.accounts` : "no rental account is enabled";
  const spentBy = (id: string) =>
    spentIn(readInstances(store), (record) => accountOfRecord(record, settings), id, Date.now());
  const refusals = accounts.map(({ id, enabled, ceiling }) => {
    if (!enabled) return `account ${id} is disabled`;
    if (ceiling === undefined) return undefined;
    return overCeiling({ name: `the ceiling of account ${id}`, ceiling, spent: spentBy(id), projected: cost });
  });
  return refusals.includes(undefined) ? undefined : refusals.join("; ");
}

function rentalRefusal(store: string, batch: Batch, rental: PlannedRental): string | undefined {
  const settings = readSettings(store).rentals;
  const missing = missingSetting(settings);
  if (missing || !settings) return missing;
  const { worker, max_cost, projected_cost: projected } = rental;
  const group = rentedGroupsOf(batch).find((each) => each.worker === worker);
  const highest = group?.spec.max_price_per_hour ?? Infinity;
  if (rental.price_per_hour > highest)
    return `every GPU type of batch ${batch.name} is over the ${exactUsd(highest)} per hour it allows`;
  const limits = [
    { name: "rentals.ceiling", ceiling: settings.ceiling, spent: spent(store, Date.now()) },
    {
      name: batchLimitName(batch.name),
      ceiling: max_cost ?? undefined,
      spent: spentByGroup(store, batch.name, worker, Date.now()),
    },
  ];
  const over = limits.flatMap(({ ceiling, ...limit }) =>
    ceiling === undefined ? [] : (overCeiling({ ...limit, ceiling, projected }) ?? []),
  );
  return over[0] ?? accountsRefuse(store, settings, projected, group?.account);
}

function planOf(store: string, entry: QueueEntry, labels: Labels): BatchPlan {
  const { batch } = entry;
  const refusals = entryProblems(store, batch);
  const { rentals: wholeRentals, unpriced } = rentalsOf(store, batch.name);
  if (refusals.length)
    return {
      stages: [],
      rentals: wholeRentals,
      fitting: [],
      problems: [`batch ${batch.name} is refused: ${refusals.join("; ")}`],
      usesTheGpu: false,
    };
  const plans = plansOf(store, entry);
  const rentals =
    entry.state === "stopped"
      ? wholeRentals
      : wholeRentals.flatMap((rental) => withoutStoppedJobs(batch, plans, rental));
  const refused = rentals.flatMap((rental) => {
    const why = rentalRefusal(store, batch, rental);
    return why ? [{ rental, stages: rental.stages, why }] : [];
  });
  const starts = stagesToStart(batch, plans, labels).filter(
    ({ stage }) => !refused.some(({ stages }) => stages.includes(stage)),
  );
  return {
    stages: starts,
    rentals,
    fitting: rentals.filter((rental) => !refused.some((each) => each.rental === rental)),
    problems: [
      ...refused.map(({ stages, why }) => `batch ${batch.name} rents no machine for ${stages.join(", ")}: ${why}`),
      ...(unpriced ? [`the cost of batch ${batch.name} is not known, so no limit was checked: ${unpriced}`] : []),
    ],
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

const sumOf = (rentals: PlannedRental[]) => rentals.reduce((sum, rental) => sum + rental.projected_cost, 0);

export function dryRunOf(scope: Scope, only?: string): DryRunReport {
  const store = storeOf(scope);
  assertRunnerStore(store);
  const entries = entriesOf(scope, store, only);
  const plans = entries.map((entry) => planOf(store, entry, scope.config.steps.labels));
  const stopped = entries.filter(({ state }) => state === "stopped").map((entry) => stoppedText(scope, entry));
  const stages = stopped.length ? [] : plans.flatMap((plan) => plan.stages);
  const rentals = plans.flatMap((plan) => plan.rentals);
  const projected = sumOf(rentals);
  const { spent: spentSoFar, ceiling, enabled } = rentalsReport(store);
  const fitting = sumOf(plans.flatMap((plan) => plan.fitting));
  const overTogether =
    enabled && ceiling !== null && overCeiling({ ceiling, spent: spentSoFar, projected: fitting }) !== undefined;
  const gpuIsHeld = plans.some((plan) => plan.usesTheGpu) && isHeld(envVar(process.env, "GPU_LOCK") || GPU_LOCK_NAME);
  const problems = [
    ...plans.flatMap((plan) => plan.problems),
    ...(overTogether
      ? [
          `the machines that fit one by one project ${usd(fitting)} together, with ${usd(spentSoFar)} spent of a ceiling of ${usd(ceiling)}: the later ones may be refused`,
        ]
      : []),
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
    spent: spentSoFar,
    ceiling,
    agent_cap: agentCapOf(store),
    rentals_on: enabled,
    problems,
    would_refuse: isHeld(runnerLockName(store)) ? RUNNER_WORKS : idle,
  };
}

const HEADING_WIDTH = 14;
const row = (heading: string, text: string) => `${heading.padEnd(HEADING_WIDTH)}${text}`;

const typesOf = ({ gpu_type, gpu_count, fallback_gpus = [] }: PlannedRental) =>
  `${gpu_count > 1 ? `${gpu_count} × ` : ""}${[gpu_type, ...fallback_gpus].join(" or ")}`;

const rentalRow = (rental: PlannedRental) => {
  const { batch, jobs, stages, projected_cost, max_cost } = rental;
  const limit = max_cost === null ? "no batch limit" : `batch limit ${usd(max_cost)}`;
  return row(
    "would rent",
    `${typesOf(rental)} for ${batch}: ${jobs} jobs of ${stages.join(", ")}, about ${usd(projected_cost)}, ${limit}`,
  );
};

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
