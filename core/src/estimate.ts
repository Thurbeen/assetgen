import { rentalsReport } from "./rentals-report.ts";
import { readEvents } from "./runner/journal.ts";
import { readQueue } from "./runner/queue.ts";
import { grantState } from "./rental/allowance.ts";
import { gpuChoicesOf, projectedSeconds } from "./rental/budget.ts";
import { costOfSeconds } from "./rental/ledger.ts";
import { agentCapOf, readSettings } from "./rental/settings.ts";
import type { Batch, Placement } from "./runner/schema.ts";
import { placementIn, savedPipeline } from "./runner/stage-settings.ts";

export type StageToRun = { stage: string; worker?: string; placement?: Placement };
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
export type RentalCosts = { startup: number[]; perJob: number[] };
export type History = { durations: Map<string, number[]>; rentals: Map<string, RentalCosts> };

export const RECENT_RUNS = 10;

const SECONDS_PER_HOUR = 3600;

export const historyKey = (first: string, second: string) => JSON.stringify([first, second]);

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? (sorted[middle] as number)
    : ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
}

function durationsOf(store: string): Map<string, number[]> {
  const workers = new Map(
    readQueue(store).flatMap((entry) =>
      entry.batch.stages.map(
        (definition) => [historyKey(entry.batch.name, definition.stage), definition.worker] as const,
      ),
    ),
  );
  const started = new Map<string, number>();
  const durations = new Map<string, number[]>();
  for (const event of readEvents(store)) {
    const { job_key: jobKey, batch, stage, seconds } = event.data as Record<string, unknown>;
    if (typeof jobKey !== "string" || typeof batch !== "string" || typeof stage !== "string") continue;
    if (event.type === "thurcast.stage.running") started.set(jobKey, Date.parse(event.at));
    if (event.type !== "thurcast.stage.produced" || !started.has(jobKey)) continue;
    const worker = workers.get(historyKey(batch, stage));
    const key = worker === undefined ? undefined : historyKey(stage, worker);
    if (key)
      durations.set(key, [
        ...(durations.get(key) ?? []),
        typeof seconds === "number" ? seconds : (Date.parse(event.at) - (started.get(jobKey) as number)) / 1000,
      ]);
    started.delete(jobKey);
  }
  return durations;
}

function rentalsOf(store: string): Map<string, RentalCosts> {
  const rentals = new Map<string, RentalCosts>();
  for (const instance of rentalsReport(store).instances) {
    if (instance.state !== "deleted" || instance.jobs === 0 || instance.running_at === null) continue;
    const startedAt = Date.parse(instance.created_at);
    const answeredAt = Date.parse(instance.running_at);
    const perHour = instance.price_per_hour / SECONDS_PER_HOUR;
    const startup = (perHour * Math.max(0, answeredAt - startedAt)) / 1000;
    const perJob = (instance.cost - startup) / instance.jobs;
    for (const stage of instance.stages) {
      const key = historyKey(stage, instance.worker);
      const found = rentals.get(key) ?? { startup: [], perJob: [] };
      rentals.set(key, { startup: [...found.startup, startup], perJob: [...found.perJob, perJob] });
    }
  }
  return rentals;
}

export function readHistory(store: string): History {
  return { durations: durationsOf(store), rentals: rentalsOf(store) };
}

const recent = (values: number[] | undefined) => (values ?? []).slice(-RECENT_RUNS);

function rentedCost(costs: RentalCosts | undefined, assets: number): number | null {
  const startup = median(recent(costs?.startup));
  const perJob = median(recent(costs?.perJob));
  return startup === null || perJob === null ? null : startup + perJob * assets;
}

type Machine = { stages: string[]; worker: string; jobs: number };

export function atLeastAsBefore(store: string, { stages, worker, jobs }: Machine, projected: number): number {
  const rentals = rentalsOf(store);
  const before = stages.map((stage) => rentedCost(rentals.get(historyKey(stage, worker)), jobs) ?? 0);
  return Math.max(projected, ...before);
}

const sumOrNull = (values: (number | null)[]) =>
  values.some((value) => value === null) ? null : values.reduce((sum: number, value) => sum + (value as number), 0);

export function estimate(history: History, stages: StageToRun[], assets: number): RunEstimate | null {
  if (!stages.length) return null;
  const estimated = stages.map(({ stage, worker, placement }): StageEstimate => {
    const runsOn: RunsOn = placement === "rented" ? "rented" : "local";
    const key = worker === undefined ? undefined : historyKey(stage, worker);
    const durations = recent(key ? history.durations.get(key) : undefined);
    const perAsset = median(durations);
    return {
      stage,
      ...(worker === undefined ? {} : { worker }),
      runsOn,
      history: durations.length,
      seconds: perAsset === null ? null : perAsset * assets,
      cost: runsOn === "local" ? 0 : rentedCost(key ? history.rentals.get(key) : undefined, assets),
    };
  });
  return {
    assets,
    runsOn: estimated.some((stage) => stage.runsOn === "rented") ? "rented" : "local",
    stages: estimated,
    seconds: sumOrNull(estimated.map((stage) => stage.seconds)),
    cost: sumOrNull(estimated.map((stage) => stage.cost)),
  };
}

export type QueuedStep = {
  stage: string;
  worker?: string;
  state: string;
  ahead?: number;
  started_at?: string;
  placement?: Placement;
  slots?: number;
};

const runsAlone = (step: QueuedStep) => step.placement !== "rented" && (step.slots ?? 1) === 1;

function medianOf(history: History, step: QueuedStep): number | null {
  if (!runsAlone(step) || step.worker === undefined) return null;
  return median(recent(history.durations.get(historyKey(step.stage, step.worker))));
}

function busyFor(history: History, running: QueuedStep[], now: number): number | null {
  if (!running.length) return null;
  let busy = 0;
  for (const step of running) {
    const took = medianOf(history, step);
    if (took === null || step.started_at === undefined) return null;
    const left = took - (now - Date.parse(step.started_at)) / 1000;
    if (left < 0) return null;
    busy = Math.max(busy, left);
  }
  return busy;
}

export function queueStarts(history: History, steps: QueuedStep[], now: number): Map<number, number> {
  const starts = new Map<number, number>();
  const byPlace = new Map(steps.flatMap((step) => (step.ahead === undefined ? [] : [[step.ahead, step] as const])));
  let at = busyFor(
    history,
    steps.filter((step) => step.state === "running"),
    now,
  );
  for (let ahead = 0; at !== null && byPlace.has(ahead); ahead++) {
    starts.set(ahead, at);
    const took = medianOf(history, byPlace.get(ahead) as QueuedStep);
    at = took === null ? null : at + took;
  }
  return starts;
}

export const usd = (amount: number) => `$${amount.toFixed(2)}`;

const CENTS = 2;
const FINEST_DIGITS = 6;

function amountsThatDiffer(one: number, other: number): [string, string] {
  let digits = CENTS;
  while (digits < FINEST_DIGITS && one.toFixed(digits) === other.toFixed(digits)) digits += 1;
  return [`$${one.toFixed(digits)}`, `$${other.toFixed(digits)}`];
}

type Budget = { cap: number; left: number };

const budgetOf = (store: string): Budget => {
  const grant = grantState(store);
  return { cap: agentCapOf(store), left: grant?.standing === "active" ? grant.left : 0 };
};

export function startRefusal(run: RunEstimate | null, { cap, left }: Budget, dearest = 0): string | undefined {
  if (run === null || run.runsOn === "local") return undefined;
  const budget = left > 0 ? `only ${usd(left)} is left of the budget granted` : "no budget is granted";
  if (run.cost === null)
    return left > 0
      ? undefined
      : `the run rents a GPU and has no cost history yet to hold under the agent cap of ${usd(cap)}, and ${budget}`;
  const cost = Math.max(run.cost, dearest);
  if (cost <= Math.max(cap, left)) return undefined;
  const [estimated, allowed] = amountsThatDiffer(cost, cap);
  return `the run's estimate of ${estimated} is over the agent cap of ${allowed}, and ${budget}`;
}

function refusalNow(store: string, run: RunEstimate, dearest: number): string | undefined {
  try {
    return startRefusal(run, budgetOf(store), dearest);
  } catch (error) {
    return `the budget grants cannot be read: ${(error as Error).message}`;
  }
}

export function machineRefusal(store: string, machine: Machine, projected: number): string | undefined {
  const { cap, left } = budgetOf(store);
  const cost = atLeastAsBefore(store, machine, projected);
  if (cost <= left || (cap > 0 && cost <= cap)) return undefined;
  const [projectedCost, allowed] = amountsThatDiffer(cost, cap);
  return `a run an agent starts rents no machine for ${machine.stages.join(", ")}: ${projectedCost} is over the agent cap of ${allowed} per machine; a person can start it on the page`;
}

export type StartForecast = { estimate?: RunEstimate; warning?: string };

export function forecastStart(
  store: string,
  stages: StageToRun[],
  assets: number,
  agentTask: string | undefined,
  dearest = 0,
): StartForecast {
  const pipeline = savedPipeline(store);
  const asRun = stages.map((stage) => ({ ...stage, placement: stage.placement ?? placementIn(pipeline, stage.stage) }));
  const run = estimate(readHistory(store), asRun, assets);
  if (run?.runsOn !== "rented") return {};
  const refusal = agentTask === undefined ? undefined : refusalNow(store, run, dearest);
  return {
    estimate: run,
    ...(refusal
      ? { warning: `this would be refused at the start: ${refusal}; a person can start it on the page` }
      : {}),
  };
}

export const forecastOf = ({ estimate: run, warning }: StartForecast): StartForecast => ({
  ...(run ? { estimate: run } : {}),
  ...(warning ? { warning } : {}),
});

const timeOf = (seconds: number | null) => (seconds === null ? "no history yet" : `about ${Math.round(seconds)} s`);

export const estimateLine = ({ runsOn, seconds, cost }: Pick<RunEstimate, "runsOn" | "seconds" | "cost">) =>
  `${runsOn}, ${timeOf(seconds)}${cost === null ? "" : `, ${usd(cost)}`}`;

export const forecastLines = ({ estimate: run, warning }: StartForecast): string[] => [
  ...(run ? [`estimate: ${estimateLine(run)}`] : []),
  ...(warning ? [`warning: ${warning}`] : []),
];

function dearestOf(store: string, { workers, stages, assets }: Batch): number {
  const prices = readSettings(store).rentals?.prices ?? {};
  const costs = Object.entries(workers).map(([name, { rental }]) => {
    if (!rental?.fallback_gpus) return 0;
    const jobs = assets.length * stages.filter(({ worker }) => worker === name).length;
    const perHour = gpuChoicesOf(rental).map(
      ({ gpu_type, price_per_hour }) => prices[gpu_type] ?? price_per_hour ?? rental.max_price_per_hour ?? Infinity,
    );
    const highest = Math.min(Math.max(...perHour), rental.max_price_per_hour ?? Infinity);
    return costOfSeconds(highest * (rental.gpu_count ?? 1), projectedSeconds(rental, jobs));
  });
  return costs.reduce((sum, cost) => sum + cost, 0);
}

export const forecastBatch = (store: string, batch: Batch, agentTask: string | undefined): StartForecast =>
  forecastStart(store, batch.stages, batch.assets.length, agentTask, dearestOf(store, batch));

export function redoStages(
  store: string,
  asset: string,
  stage: string,
  queue: ReturnType<typeof readQueue> = readQueue(store),
): StageToRun[] {
  const entry = queue.findLast(
    (candidate) =>
      candidate.batch.assets.some((spec) => spec.id === asset) &&
      candidate.batch.stages.some((definition) => definition.stage === stage),
  );
  const rerun = new Set([stage]);
  for (const definition of entry?.batch.stages ?? [])
    if (definition.needs.some((need) => rerun.has(need))) rerun.add(definition.stage);
  return (entry?.batch.stages ?? [])
    .filter((definition) => rerun.has(definition.stage))
    .map(({ stage: name, worker, placement }) => ({ stage: name, worker, ...(placement ? { placement } : {}) }));
}
