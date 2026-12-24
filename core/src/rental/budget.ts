import type { RentalSpec } from "./schema.ts";

export const projectedSeconds = (spec: RentalSpec, jobs: number): number =>
  spec.startup_seconds + jobs * spec.seconds_per_job;

export type GpuChoice = { gpu_type: string; price_per_hour?: number };

export const gpuChoicesOf = ({ gpu_type, price_per_hour, fallback_gpus = [] }: RentalSpec): GpuChoice[] => [
  { gpu_type, ...(price_per_hour === undefined ? {} : { price_per_hour }) },
  ...fallback_gpus,
];

export const fallbacksOf = ({ fallback_gpus }: RentalSpec) =>
  fallback_gpus ? { fallback_gpus: fallback_gpus.map(({ gpu_type }) => gpu_type) } : {};

export const batchLimitName = (batch: string): string => `the limit of batch ${batch}`;

export const usd = (amount: number): string => `$${amount.toFixed(4)}`;

export function overCeiling({
  ceiling,
  spent,
  projected,
  name = "rentals.ceiling",
}: {
  ceiling: number;
  spent: number;
  projected: number;
  name?: string;
}): string | undefined {
  if (spent + projected <= ceiling) return undefined;
  return `${name} is ${usd(ceiling)}: ${usd(spent)} is spent and this batch projects ${usd(projected)}, which is over the ${usd(Math.max(0, ceiling - spent))} that remains`;
}
