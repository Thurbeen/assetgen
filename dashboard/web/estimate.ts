export type RunEstimate = {
  assets: number;
  runsOn: "local" | "rented";
  seconds: number | null;
  cost: number | null;
  stages: { stage: string; runsOn: "local" | "rented"; history: number; seconds: number | null; cost: number | null }[];
};

const SECONDS_PER_MINUTE = 60;
const MINUTES_PER_HOUR = 60;
const NO_HISTORY = "no history yet";

export const usd = (amount: number) => `$${amount.toFixed(2)}`;

export function duration(seconds: number): string {
  const minutes = Math.round(seconds / SECONDS_PER_MINUTE);
  if (minutes < 1) return `about ${Math.max(1, Math.round(seconds))} s`;
  if (minutes < MINUTES_PER_HOUR) return `about ${minutes} min`;
  return `about ${Math.floor(minutes / MINUTES_PER_HOUR)} h ${minutes % MINUTES_PER_HOUR} min`;
}

export function estimateText({ runsOn, seconds, cost }: RunEstimate): string {
  const where = runsOn === "rented" ? "rented GPU" : "local GPU";
  if (seconds === null && cost === null) return `${where} · ${NO_HISTORY}`;
  const time = seconds === null ? `time: ${NO_HISTORY}` : duration(seconds);
  const price = cost === null ? `cost: ${NO_HISTORY}` : usd(cost);
  return `${where} · ${time} · ${price}`;
}

export const estimateNote = (estimate: RunEstimate | null | undefined, unit: "stage" | "step" = "stage") =>
  estimate
    ? `<p class="mono note run-estimate" data-estimate>${estimateText(estimate)}</p><p class="faint">From the median of the last runs of the same ${unit} and worker in this store. Local runs cost nothing.</p>`
    : `<p class="mono note run-estimate" data-estimate>Nothing is queued by this now: it runs nothing and costs $0.00.</p>`;

const sumOrNull = (values: (number | null)[]) =>
  values.some((value) => value === null) ? null : values.reduce((sum: number, value) => sum + (value as number), 0);

export function combined(estimates: RunEstimate[]): RunEstimate | undefined {
  if (!estimates.length) return undefined;
  return {
    assets: Math.max(...estimates.map((estimate) => estimate.assets)),
    runsOn: estimates.some((estimate) => estimate.runsOn === "rented") ? "rented" : "local",
    seconds: sumOrNull(estimates.map((estimate) => estimate.seconds)),
    cost: sumOrNull(estimates.map((estimate) => estimate.cost)),
    stages: estimates.flatMap((estimate) => estimate.stages),
  };
}
