import { applyReviews, entryProblems, loadManifests, planBatch, readReviews } from "../runner/plan.ts";
import { stagesHeldAfter } from "../runner/queue.ts";
import { Refusal } from "../runner/queue.ts";
import { queueAsRun } from "../runner/stage-settings.ts";
import { batchLimitName, overCeiling, projectedSeconds, usd } from "./budget.ts";
import { costOfSeconds, spent, spentByGroup } from "./ledger.ts";
import { plansOfGroup, rentedGroupsOf } from "./provisioner.ts";
import { missingSetting, readSettings, SETTINGS_FILE } from "./settings.ts";

export type PlannedRental = {
  batch: string;
  worker: string;
  gpu_type: string;
  gpu_count: number;
  image: string;
  stages: string[];
  jobs: number;
  projected_seconds: number;
  price_per_hour: number;
  projected_cost: number;
  max_cost: number | null;
};

export type DryRun = {
  dry_run: true;
  rentals: PlannedRental[];
  projected_cost: number;
  spent: number;
  ceiling: number | null;
  would_refuse: string | null;
};

export function dryRun(store: string, only?: string): { report: DryRun; lines: string[] } {
  const rentals = readSettings(store).rentals;
  const entries = queueAsRun(store).filter((entry) =>
    only === undefined ? entry.state !== "stopped" : entry.batch.name === only,
  );
  if (only !== undefined && entries.length === 0) throw new Refusal(`no batch named ${only} is in the queue`);
  for (const entry of entries) {
    const problems = entryProblems(store, entry.batch, { rentalGate: false });
    if (problems.length) throw new Refusal(`batch ${entry.batch.name} is refused: ${problems.join("; ")}`);
  }
  const manifests = loadManifests(store, entries);
  const { decisions } = applyReviews(store, manifests, readReviews(store));
  const planned: PlannedRental[] = [];
  const lines: string[] = [];
  let overBatchLimit: string | undefined;
  for (const { batch } of entries) {
    const held = stagesHeldAfter(batch);
    const plans = planBatch(store, batch, manifests, decisions).filter((plan) => !held.has(plan.stage));
    for (const group of rentedGroupsOf(batch)) {
      const { spec } = group;
      const jobs = plansOfGroup(group, plans).filter(
        (plan) => plan.kind === "runnable" || (plan.kind === "waiting" && !plan.blockedByFailure),
      ).length;
      if (jobs === 0) continue;
      const price = rentals?.prices?.[spec.gpu_type] ?? spec.price_per_hour;
      if (price === undefined)
        throw new Refusal(
          `rentals.prices has no price for ${spec.gpu_type} in ${SETTINGS_FILE} and the batch lists none: a dry run reads its prices there and asks the provider nothing`,
        );
      const count = spec.gpu_count ?? 1;
      const seconds = projectedSeconds(spec, jobs);
      const cost = costOfSeconds(price * count, seconds);
      planned.push({
        batch: batch.name,
        worker: group.worker,
        gpu_type: spec.gpu_type,
        gpu_count: count,
        image: spec.image,
        stages: group.stages,
        jobs,
        projected_seconds: seconds,
        price_per_hour: price,
        projected_cost: cost,
        max_cost: spec.max_cost ?? null,
      });
      if (spec.max_cost !== undefined)
        overBatchLimit ??= overCeiling({
          name: batchLimitName(batch.name),
          ceiling: spec.max_cost,
          spent: spentByGroup(store, batch.name, group.worker, Date.now()),
          projected: cost,
        });
      lines.push(
        `batch ${batch.name}, worker ${group.worker}: would create 1 instance with ${count} × ${spec.gpu_type} (image ${spec.image}) for ${jobs} jobs of ${group.stages.join(", ")}: ` +
          `${spec.startup_seconds} s start-up + ${jobs} × ${spec.seconds_per_job} s = ${seconds} s at ${count} × $${price} per hour = ${usd(cost)}${spec.max_cost === undefined ? "" : `, limited to ${usd(spec.max_cost)}`}`,
      );
    }
  }
  const total = planned.reduce((sum, rental) => sum + rental.projected_cost, 0);
  const spentSoFar = spent(store, Date.now());
  const wouldRefuse =
    planned.length === 0
      ? null
      : (missingSetting(rentals) ??
        overBatchLimit ??
        (rentals?.ceiling === undefined
          ? undefined
          : overCeiling({ ceiling: rentals.ceiling, spent: spentSoFar, projected: total })) ??
        null);
  if (planned.length === 0) lines.push("no queued batch has a job for a rented GPU");
  else
    lines.push(
      `projected ${usd(total)} in all; ${usd(spentSoFar)} spent so far${rentals?.ceiling === undefined ? "" : ` of a ceiling of ${usd(rentals.ceiling)}`}`,
    );
  if (wouldRefuse) lines.push(`a run would refuse: ${wouldRefuse}`);
  lines.push("dry run: nothing was created and no job ran");
  return {
    report: {
      dry_run: true,
      rentals: planned,
      projected_cost: total,
      spent: spentSoFar,
      ceiling: rentals?.ceiling ?? null,
      would_refuse: wouldRefuse,
    },
    lines,
  };
}
