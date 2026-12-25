import type { JobResult, StageRecord } from "../documents.ts";
import { modelOf } from "../models.ts";
import type { Starter } from "../rental/allowance.ts";
import { costOfSeconds } from "../rental/ledger.ts";
import type { RentalInstance } from "../rental/schema.ts";
import type { Card } from "./gpu.ts";

export type StepRun = NonNullable<StageRecord["run"]>;
type Place = Pick<StepRun, "where" | "cost">;

export function onThisComputer(placement: "local" | "cpu", usesGpu: boolean, card: Card | undefined): Place {
  return {
    where: {
      place: "this-computer",
      placement,
      ...(usesGpu ? {} : { cpu: true as const }),
      ...(usesGpu && card ? { gpu: card } : {}),
    },
    cost: { usd: 0, basis: "this computer: nothing billed" },
  };
}

export function onAMachine({
  name,
  provider,
  account,
  gpu_type,
  gpu_count,
  price_per_hour,
}: Pick<RentalInstance, "name" | "provider" | "account" | "gpu_type" | "gpu_count" | "price_per_hour">): Place {
  return {
    where: {
      place: "rented",
      placement: "rented",
      provider,
      ...(account === undefined ? {} : { account }),
      machine: name,
      gpu: { name: gpu_type, count: gpu_count },
    },
    cost: { price_per_hour, basis: "its time on the rented machine" },
  };
}

type Asked = { batch: string; startedBy: Starter | undefined; origin: StepRun["origin"] | undefined };

export function notStarted({ batch, startedBy, origin }: Asked): StepRun {
  return {
    batch,
    ...(startedBy
      ? { started_by: { kind: startedBy.kind, name: startedBy.kind === "person" ? startedBy.who : startedBy.name } }
      : {}),
    ...(origin ? { origin } : {}),
  };
}

function attemptsAfter(sameJobBefore: StageRecord | undefined): Pick<StepRun, "attempts"> {
  if (!sameJobBefore) return { attempts: 1 };
  const before = sameJobBefore.run?.attempts;
  return before === undefined ? {} : { attempts: before + 1 };
}

export const started = (asked: Asked, place: Place, sameJobBefore: StageRecord | undefined): StepRun => ({
  ...notStarted(asked),
  ...attemptsAfter(sameJobBefore),
  started_at: new Date().toISOString(),
  ...place,
});

function withWhatWasReported(run: StepRun, result: JobResult | undefined): StepRun {
  const model = modelOf(result?.model_revision ?? null);
  const { cpu: _cpu, ...where } = run.where ?? {};
  return {
    ...run,
    ...(result?.device ? { where: { ...where, gpu: { ...where.gpu, ...result.device } } } : {}),
    ...(model ? { model } : {}),
  };
}

export function ended(run: StepRun, result: JobResult | undefined, endedAt = new Date()): StepRun {
  if (run.started_at === undefined) return run;
  const ended_at = endedAt.toISOString();
  const seconds = (Date.parse(ended_at) - Date.parse(run.started_at)) / 1000;
  const price = run.cost?.price_per_hour;
  return withWhatWasReported(
    {
      ...run,
      ended_at,
      seconds,
      ...(price === undefined ? {} : { cost: { ...run.cost, usd: costOfSeconds(price, seconds) } }),
    },
    result,
  );
}

export function foundEnded(sameJobBefore: StageRecord | undefined, result: JobResult): StepRun {
  const { ended_at: _ended, seconds: _seconds, model: _model, ...run } = sameJobBefore?.run ?? {};
  return withWhatWasReported(run, result);
}
