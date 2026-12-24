import type { RentalSpec } from "./schema.ts";

export const projectedSeconds = (spec: RentalSpec, jobs: number): number =>
  spec.startup_seconds + jobs * spec.seconds_per_job;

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
