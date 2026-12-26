import type { StageRecord } from "../documents.ts";
import type { RentalInstance } from "../rentals-report.ts";
import { isHeld, runnerLockName } from "./lock.ts";
import type { StagePlan } from "./plan.ts";

export type WhatIsAlive = {
  runnerWorks: boolean;
  machines: Pick<RentalInstance, "name" | "batch" | "stages" | "deleted_at">[];
  now: number;
};

const LONGEST_TO_SETTLE_MS = 5 * 60_000;

export function runnerSeenSince(store: string): () => boolean {
  const worked = isHeld(runnerLockName(store));
  return () => worked || isHeld(runnerLockName(store));
}

function isMachineDeleted({ run }: StageRecord, { batch, stage }: StagePlan, alive: WhatIsAlive): boolean {
  const { machines, runnerWorks, now } = alive;
  const aRunnerMaySettleIn = runnerWorks ? LONGEST_TO_SETTLE_MS : 0;
  const isDeleted = ({ deleted_at: at }: (typeof machines)[number]) =>
    at !== null && now - Date.parse(at) >= aRunnerMaySettleIn;
  if (run?.where) return machines.some((each) => each.name === run.where?.machine && isDeleted(each));
  const ofTheStep = machines.filter((each) => each.batch === (run?.batch ?? batch.name) && each.stages.includes(stage));
  return ofTheStep.length > 0 && ofTheStep.every(isDeleted);
}

export function whyCutShort(record: StageRecord, plan: StagePlan, alive: WhatIsAlive): string | undefined {
  if (record.state !== "running") return undefined;
  if (isMachineDeleted(record, plan, alive)) return "stopped, not finished: its rented machine is deleted";
  return alive.runnerWorks ? undefined : "stopped, not finished: its runner ended";
}
