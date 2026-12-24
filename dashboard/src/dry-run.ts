import { envVar, NAME } from "../../core/src/compat.ts";
import { ContractError } from "../../core/src/contract.ts";
import { usd } from "../../core/src/estimate.ts";
import { type PlannedRental, dryRun } from "../../core/src/rental/dry-run.ts";
import { rentedGroupOf } from "../../core/src/rental/provisioner.ts";
import { rentalsReport } from "../../core/src/rentals-report.ts";
import { GPU_LOCK_NAME, isHeld, runnerLockName } from "../../core/src/runner/lock.ts";
import { applyReviews, entryProblems, loadManifests, planBatch, readReviews } from "../../core/src/runner/plan.ts";
import { Refusal, stagesHeldAfter } from "../../core/src/runner/queue.ts";
import type { QueueEntry } from "../../core/src/runner/schema.ts";
import { executorOf, queueAsRun } from "../../core/src/runner/stage-settings.ts";
import type { Config } from "./config.ts";
import { type PlannedStage, runPlan } from "./runs.ts";

export type DryRunReport = {
  dry_run: true;
  batch: string | null;
  jobs: number;
  stages: PlannedStage[];
  rentals: PlannedRental[];
  projected_cost: number;
  spent: number;
  ceiling: number | null;
  rentals_on: boolean;
  problems: string[];
  would_refuse: string | null;
};

type Planned = Pick<DryRunReport, "stages" | "problems" | "would_refuse">;

const PLACES = {
  cpu: "on this machine's CPU",
  auto: "on this machine's GPU or a rented one",
  local: "on this machine's GPU",
};

function stagesOf(store: string, entry: QueueEntry, labels: Record<string, string>): PlannedStage[] {
  const { batch } = entry;
  const manifests = loadManifests(store, [entry]);
  const { decisions } = applyReviews(store, manifests, readReviews(store));
  const held = stagesHeldAfter(batch);
  const runnable = planBatch(store, batch, manifests, decisions).filter(
    (plan) => plan.kind === "runnable" && !held.has(plan.stage),
  );
  return batch.stages.flatMap((definition) => {
    const assets = runnable.filter((plan) => plan.stage === definition.stage).map((plan) => plan.asset);
    if (assets.length === 0) return [];
    const { stage } = definition;
    const { place } = executorOf(definition);
    const where =
      place === "rented" ? `on a rented ${rentedGroupOf(batch, stage)?.spec.gpu_type ?? "GPU"}` : PLACES[place];
    return [{ stage, label: labels[stage] ?? stage, assets: [...new Set(assets)], where }];
  });
}

function whyItCannotStart({ state, stop, batch: { name } }: QueueEntry): string | undefined {
  if (state === "stopped")
    return `batch ${name} is on hold (${stop?.reason ?? "stopped"}): ${NAME} batch resume ${name} releases it`;
  if (state === "done") return `batch ${name} is done: nothing is left to start`;
  return undefined;
}

const anotherRunWorks = (store: string) =>
  isHeld(runnerLockName(store)) || isHeld(envVar(process.env, "GPU_LOCK") || GPU_LOCK_NAME);

function planOfBatch(config: Config, name: string): Planned {
  const { store } = config;
  const entry = queueAsRun(store).find((candidate) => candidate.batch.name === name);
  if (!entry) throw new Refusal(`no batch named ${name} is in the queue: ${NAME} batch list shows the batches`);
  const locked = anotherRunWorks(store) ? runPlan(config).refused : null;
  const idle = whyItCannotStart(entry);
  if (idle) return { stages: [], problems: [], would_refuse: locked ?? idle };
  const problems = entryProblems(store, entry.batch).map((problem) => `batch ${name} is refused: ${problem}`);
  const stages = problems.length ? [] : stagesOf(store, entry, config.steps.labels);
  const nothing = stages.length ? null : `no job of batch ${name} can start now`;
  return { stages, problems, would_refuse: locked ?? problems[0] ?? nothing };
}

function planOfQueue(config: Config): Planned {
  const { stages, problems, refused } = runPlan(config);
  return { stages, problems, would_refuse: refused };
}

function rentalsOf(store: string, only: string | undefined) {
  try {
    const { rentals, projected_cost, would_refuse } = dryRun(store, only).report;
    return { rentals, projected_cost, refused: would_refuse };
  } catch (error) {
    if (!(error instanceof Refusal || error instanceof ContractError)) throw error;
    return { rentals: [], projected_cost: 0, refused: error.message };
  }
}

export function dryRunOf(config: Config, only?: string): DryRunReport {
  const planned = only === undefined ? planOfQueue(config) : planOfBatch(config, only);
  const { rentals, projected_cost, refused } = rentalsOf(config.store, only);
  const { spent, ceiling, enabled } = rentalsReport(config.store);
  const problems = [...new Set([...planned.problems, ...(refused ? [refused] : [])])];
  return {
    dry_run: true,
    batch: only ?? null,
    jobs: planned.stages.reduce((sum, { assets }) => sum + assets.length, 0),
    stages: planned.stages,
    rentals,
    projected_cost,
    spent,
    ceiling,
    rentals_on: enabled,
    problems,
    would_refuse: planned.would_refuse ?? refused,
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
      `${usd(plan.spent)} spent, ${plan.ceiling === null ? "no ceiling" : `ceiling ${usd(plan.ceiling)}`}, rentals ${plan.rentals_on ? "on" : "off"}`,
    ),
    ...(plan.would_refuse ? [row("would refuse", plan.would_refuse)] : []),
    ...plan.problems.filter((problem) => problem !== plan.would_refuse).map((problem) => row("problem", problem)),
    "dry run: nothing was rented, started or written",
  ];
}
