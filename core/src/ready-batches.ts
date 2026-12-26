import { usd } from "./rental/budget.ts";
import { dryRun } from "./rental/dry-run.ts";
import { rentedGroupOf } from "./rental/provisioner.ts";
import type { RentalSpec } from "./rental/schema.ts";
import { ContractError } from "./contract.ts";
import { applyReviews, entryProblems, loadManifests, planBatch, readReviews, type StagePlan } from "./runner/plan.ts";
import { assertRunnerStore, Refusal, stagesHeldAfter } from "./runner/queue.ts";
import type { Batch, QueueEntry } from "./runner/schema.ts";
import { executorOf, queueAsRun } from "./runner/stage-settings.ts";
import { batchTitles } from "./runner/titles.ts";
import { rentsAMachine } from "./runner/which-batches.ts";

export const EXIT_LISTED = 4;

export type ReadyBatch = {
  batch: string;
  title: string;
  jobs: number;
  where: string[];
  rents: boolean;
  projected_cost: number | null;
  problem: string | null;
  command: string;
};

export type Listing = {
  started: false;
  ready: ReadyBatch[];
  projected_cost: number;
  next: { one: string; all_local: string };
};

export type RunCommands = { named: (batch: string) => string; allLocal: string };

const PLACES = {
  cpu: "on this machine's CPU",
  auto: "on this machine's GPU",
  local: "on this machine's GPU",
};

function typesOf(spec: RentalSpec | undefined): string {
  const others = spec?.fallback_gpus?.length ?? 0;
  return `${spec?.gpu_type ?? "GPU"}${others ? ` or one of ${others} other ${others === 1 ? "type" : "types"}` : ""}`;
}

export const placementOf = (batch: Batch, stage: string) =>
  executorOf(batch.stages.find((each) => each.stage === stage) as Batch["stages"][number]).place;

export function whereItRuns(batch: Batch, stage: string): string {
  const place = placementOf(batch, stage);
  return place === "rented" ? `on a rented ${typesOf(rentedGroupOf(batch, stage)?.spec)}` : PLACES[place];
}

export const isStopped = (plan: StagePlan) => plan.kind === "runnable" && plan.previous?.state === "stopped";

export const canStart = (plan: StagePlan) => plan.kind === "runnable" && !isStopped(plan);

export const willRun = (plan: StagePlan) => canStart(plan) || (plan.kind === "waiting" && !plan.blockedByFailure);

export function plansOf(store: string, entry: QueueEntry): StagePlan[] {
  const manifests = loadManifests(store, [entry]);
  const { decisions } = applyReviews(store, manifests, readReviews(store));
  const held = stagesHeldAfter(entry.batch);
  return planBatch(store, entry.batch, manifests, decisions).filter((plan) => !held.has(plan.stage));
}

function costOf(store: string, batch: Batch): Pick<ReadyBatch, "projected_cost" | "problem"> {
  if (!rentsAMachine(batch)) return { projected_cost: 0, problem: null };
  try {
    const { projected_cost, would_refuse } = dryRun(store, batch.name).report;
    return { projected_cost, problem: would_refuse };
  } catch (error) {
    if (!(error instanceof Refusal || error instanceof ContractError)) throw error;
    return { projected_cost: null, problem: error.message };
  }
}

function readyOrRefused(store: string, entry: QueueEntry): Omit<ReadyBatch, "title" | "command"> | undefined {
  const { batch } = entry;
  const row = { batch: batch.name, rents: rentsAMachine(batch) };
  const broken = entryProblems(store, batch, { rentalGate: false });
  if (broken.length) return { ...row, jobs: 0, where: [], projected_cost: null, problem: broken.join("; ") };
  const plans = plansOf(store, entry);
  const jobs = plans.filter(canStart).length;
  if (jobs === 0) return undefined;
  const where = [...new Set(plans.filter(willRun).map(({ stage }) => whereItRuns(batch, stage)))];
  return { ...row, jobs, where, ...costOf(store, batch) };
}

export function readyBatches(store: string, { named }: RunCommands): ReadyBatch[] {
  assertRunnerStore(store);
  const queue = queueAsRun(store);
  const titles = batchTitles(queue);
  return queue.flatMap((entry) => {
    const ready = entry.state === "stopped" ? undefined : readyOrRefused(store, entry);
    if (!ready) return [];
    return [{ ...ready, title: titles.get(ready.batch) ?? ready.batch, command: named(ready.batch) }];
  });
}

export const leftOutOfAllLocal = (store: string, commands: RunCommands): ReadyBatch[] =>
  readyBatches(store, commands).filter(({ rents }) => rents);

export function listInsteadOfStarting(store: string, commands: RunCommands): Listing {
  const ready = readyBatches(store, commands);
  return {
    started: false,
    ready,
    projected_cost: ready.reduce((sum, { projected_cost }) => sum + (projected_cost ?? 0), 0),
    next: { one: commands.named("BATCH"), all_local: commands.allLocal },
  };
}

const jobsText = (jobs: number) => `${jobs} ${jobs === 1 ? "job" : "jobs"}`;

function costText({ rents, projected_cost }: ReadyBatch): string {
  if (!rents) return "";
  return projected_cost === null ? ", at a cost that is not known" : `, about ${usd(projected_cost)}`;
}

const readyText = (row: ReadyBatch): string =>
  `${row.title}: ${[jobsText(row.jobs), ...row.where].join(", ")}${costText(row)}${row.problem ? ` (a run would refuse it: ${row.problem})` : ""}`;

export const leftOutLines = (left: ReadyBatch[]): string[] =>
  left.map((row) => `not started, it rents: ${readyText(row)}\n         start it by its name: ${row.command}`);

export function listingLines({ ready, projected_cost, next }: Listing): string[] {
  const renting = ready.filter(({ rents }) => rents).length;
  return [
    ...ready.map((row) => `ready    ${readyText(row)}`),
    ready.length
      ? `${ready.length} ready, ${renting} of them on rented machines: about ${usd(projected_cost)} in all`
      : "no batch has a job that can start",
    "nothing was started: a run starts a batch by its name",
    `one batch:                        ${next.one}`,
    `every batch that rents nothing:   ${next.all_local}`,
  ];
}
