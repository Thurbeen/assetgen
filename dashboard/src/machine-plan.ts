import { accountOfRecord, orderedAccounts } from "../../core/src/rental/accounts.ts";
import {
  batchLimitName,
  gpuChoicesOf,
  overCeiling,
  projectedSeconds,
  usd as exactUsd,
} from "../../core/src/rental/budget.ts";
import type { PlannedRental } from "../../core/src/rental/dry-run.ts";
import { costOf, costOfSeconds, readInstances } from "../../core/src/rental/ledger.ts";
import { plansOfGroup, type RentedGroup, rentedGroupsOf } from "../../core/src/rental/provisioner.ts";
import type { RentalInstance, RentalSettings } from "../../core/src/rental/schema.ts";
import { missingSetting, readSettings } from "../../core/src/rental/settings.ts";
import type { StagePlan } from "../../core/src/runner/plan.ts";
import type { Batch } from "../../core/src/runner/schema.ts";

export type Spending = {
  settings: RentalSettings | undefined;
  spentOn: (of?: (record: RentalInstance) => boolean) => number;
};
export type MachinePlan = { rental: PlannedRental; refusal: string | undefined };

const mayNeverHaveExisted = ({ id, deleted_at }: RentalInstance) => id === null && deleted_at === null;

export function spendingOf(store: string): Spending {
  const now = Date.now();
  const records = readInstances(store).filter((record) => !mayNeverHaveExisted(record));
  return {
    settings: readSettings(store).rentals,
    spentOn: (of = () => true) => records.filter(of).reduce((sum, record) => sum + costOf(record, now), 0),
  };
}

function accountsRefuse({ settings, spentOn }: Spending, named: string | undefined, projected: number) {
  const accounts = orderedAccounts(settings).filter(({ id, enabled }) =>
    named === undefined ? enabled : id === named,
  );
  if (accounts.length === 0)
    return named ? `no account ${named} is in rentals.accounts` : "no rental account is enabled";
  const refusals = accounts.map(({ id, enabled, ceiling }) => {
    if (!enabled) return `account ${id} is disabled`;
    if (ceiling === undefined) return undefined;
    const spent = spentOn((record) => accountOfRecord(record, settings) === id);
    return overCeiling({ name: `the ceiling of account ${id}`, ceiling, spent, projected });
  });
  return refusals.includes(undefined) ? undefined : refusals.join("; ");
}

function limitRefusal(spending: Spending, { batch, worker, spec, account }: RentedGroup, projected: number) {
  const { settings, spentOn } = spending;
  const ofThisMachine = (record: RentalInstance) => record.batch === batch.name && record.worker === worker;
  return (
    (settings?.ceiling === undefined
      ? undefined
      : overCeiling({ name: "rentals.ceiling", ceiling: settings.ceiling, spent: spentOn(), projected })) ??
    (spec.max_cost === undefined
      ? undefined
      : overCeiling({
          name: batchLimitName(batch.name),
          ceiling: spec.max_cost,
          spent: spentOn(ofThisMachine),
          projected,
        })) ??
    accountsRefuse(spending, account, projected)
  );
}

export function machinePlan(
  spending: Spending,
  batch: Batch,
  leftOut: StagePlan[],
  planned: PlannedRental,
): MachinePlan[] {
  const group = rentedGroupsOf(batch).find(({ worker }) => worker === planned.worker);
  if (!group) return [];
  const { spec } = group;
  const jobs = planned.jobs - plansOfGroup(group, leftOut).length;
  if (jobs === 0) return [];
  const seconds = projectedSeconds(spec, jobs);
  const highest = spec.max_price_per_hour ?? Infinity;
  const offers = gpuChoicesOf(spec)
    .map(({ gpu_type, price_per_hour }) => spending.settings?.prices?.[gpu_type] ?? price_per_hour ?? Infinity)
    .sort((one, other) => other - one)
    .map((price) => {
      const cost = costOfSeconds(price * planned.gpu_count, seconds);
      const refusal =
        price > highest
          ? `every GPU type of batch ${batch.name} is over the ${exactUsd(highest)} per hour it allows`
          : limitRefusal(spending, group, cost);
      const rental = { ...planned, jobs, projected_seconds: seconds, price_per_hour: price, projected_cost: cost };
      return { rental, refusal };
    });
  const dearestThatFits = offers.find(({ refusal }) => refusal === undefined);
  const offer = dearestThatFits ?? offers.at(-1);
  return offer ? [{ rental: offer.rental, refusal: missingSetting(spending.settings) ?? offer.refusal }] : [];
}
