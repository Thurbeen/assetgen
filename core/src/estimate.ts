import { rentalsReport } from "./rentals-report.ts";
import { readEvents } from "./runner/journal.ts";
import { readQueue, Refusal } from "./runner/queue.ts";
import { agentCapOf } from "./rental/settings.ts";
import type { Placement } from "./runner/schema.ts";

export type StageToRun = { stage: string; worker?: string; placement: Placement };
export type RunsOn = "local" | "rented";
export type StageEstimate = {
  stage: string;
  worker?: string;
  runsOn: RunsOn;
  history: number;
  seconds: number | null;
  cost: number | null;
};
export type RunEstimate = {
  assets: number;
  runsOn: RunsOn;
  stages: StageEstimate[];
  seconds: number | null;
  cost: number | null;
};
export type History = { durations: Map<string, number[]>; costs: Map<string, number[]> };

export const RECENT_RUNS = 10;

const keyOf = (stage: string, worker: string) => `${stage}|${worker}`;

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? (sorted[middle] as number)
    : ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
}

function push(map: Map<string, number[]>, key: string, value: number) {
  map.set(key, [...(map.get(key) ?? []), value]);
}

function durationsOf(store: string): Map<string, number[]> {
  const workers = new Map(
    readQueue(store).flatMap((entry) =>
      entry.batch.stages.map((definition) => [keyOf(entry.batch.name, definition.stage), definition.worker] as const),
    ),
  );
  const started = new Map<string, number>();
  const durations = new Map<string, number[]>();
  for (const event of readEvents(store)) {
    const { job_key: jobKey, batch, stage } = event.data as Record<string, unknown>;
    if (typeof jobKey !== "string" || typeof batch !== "string" || typeof stage !== "string") continue;
    if (event.type === "assetsmith.stage.running") started.set(jobKey, Date.parse(event.at));
    if (event.type !== "assetsmith.stage.produced" || !started.has(jobKey)) continue;
    const worker = workers.get(keyOf(batch, stage));
    if (worker !== undefined)
      push(durations, keyOf(stage, worker), (Date.parse(event.at) - (started.get(jobKey) as number)) / 1000);
    started.delete(jobKey);
  }
  return durations;
}

function costsOf(store: string): Map<string, number[]> {
  const costs = new Map<string, number[]>();
  for (const instance of rentalsReport(store).instances)
    if (instance.state === "deleted" && instance.jobs > 0)
      for (const stage of instance.stages) push(costs, keyOf(stage, instance.worker), instance.cost / instance.jobs);
  return costs;
}

export function readHistory(store: string): History {
  return { durations: durationsOf(store), costs: costsOf(store) };
}

function recent(map: Map<string, number[]>, stage: string, worker: string | undefined): number[] {
  const values =
    worker === undefined
      ? [...map].filter(([key]) => key.startsWith(`${stage}|`)).flatMap(([, found]) => found)
      : (map.get(keyOf(stage, worker)) ?? []);
  return values.slice(-RECENT_RUNS);
}

const sumOrNull = (values: (number | null)[], times: number) =>
  values.some((value) => value === null)
    ? null
    : values.reduce((sum: number, value) => sum + (value as number), 0) * times;

export function estimate(history: History, stages: StageToRun[], assets: number): RunEstimate {
  const estimated = stages.map(({ stage, worker, placement }): StageEstimate => {
    const runsOn: RunsOn = placement === "rented" ? "rented" : "local";
    const durations = recent(history.durations, stage, worker);
    const costs = recent(history.costs, stage, worker);
    return {
      stage,
      ...(worker === undefined ? {} : { worker }),
      runsOn,
      history: durations.length,
      seconds: median(durations),
      cost: runsOn === "local" ? 0 : median(costs),
    };
  });
  return {
    assets,
    runsOn: estimated.some((stage) => stage.runsOn === "rented") ? "rented" : "local",
    stages: estimated,
    seconds: sumOrNull(
      estimated.map((stage) => stage.seconds),
      assets,
    ),
    cost: sumOrNull(
      estimated.map((stage) => stage.cost),
      assets,
    ),
  };
}

export const usd = (amount: number) => `$${amount.toFixed(2)}`;

export function capRefusal(run: RunEstimate, cap: number): string | undefined {
  if (run.runsOn === "local") return undefined;
  if (run.cost === null)
    return `refused: the run rents a GPU and has no cost history yet, so it cannot be held under the agent cap of ${usd(cap)}; nothing ran and it cost $0.00`;
  if (run.cost > cap)
    return `refused: the run's estimate of ${usd(run.cost)} is over the agent cap of ${usd(cap)}; nothing ran and it cost $0.00`;
  return undefined;
}

export function refuseOverAgentCap(store: string, stages: StageToRun[], assets: number, agentTask: string | undefined) {
  if (agentTask === undefined) return;
  const refusal = capRefusal(estimate(readHistory(store), stages, assets), agentCapOf(store));
  if (refusal) throw new Refusal(`${agentTask} is an agent's Task: ${refusal}`);
}

export function redoStages(store: string, asset: string, stage: string): StageToRun[] {
  const entry = readQueue(store).findLast(
    (candidate) =>
      candidate.batch.assets.some((spec) => spec.id === asset) &&
      candidate.batch.stages.some((definition) => definition.stage === stage),
  );
  const rerun = new Set([stage]);
  for (const definition of entry?.batch.stages ?? [])
    if (definition.needs.some((need) => rerun.has(need))) rerun.add(definition.stage);
  return (entry?.batch.stages ?? [])
    .filter((definition) => rerun.has(definition.stage))
    .map(({ stage: name, worker, placement }) => ({ stage: name, worker, placement }));
}
