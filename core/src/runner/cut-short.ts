import type { StageRecord } from "../documents.ts";
import type { RentalInstance } from "../rentals-report.ts";
import { isHeld, runnerLockName } from "./lock.ts";
import type { StagePlan } from "./plan.ts";

export type WhatIsAlive = {
  runnerWorks: boolean;
  machines: Pick<RentalInstance, "name" | "batch" | "stages" | "state">[];
};

export function runnerSeenSince(store: string): () => boolean {
  const worked = isHeld(runnerLockName(store));
  return () => worked || isHeld(runnerLockName(store));
}

function isMachineDeleted({ run }: StageRecord, { batch, stage }: StagePlan, { machines }: WhatIsAlive): boolean {
  if (run?.where) return machines.some(({ name, state }) => name === run.where?.machine && state === "deleted");
  const ofTheStep = machines.filter((each) => each.batch === (run?.batch ?? batch.name) && each.stages.includes(stage));
  return ofTheStep.length > 0 && ofTheStep.every(({ state }) => state === "deleted");
}

export function whyCutShort(record: StageRecord, plan: StagePlan, alive: WhatIsAlive): string | undefined {
  if (record.state !== "running") return undefined;
  if (isMachineDeleted(record, plan, alive)) return "stopped, not finished: its rented machine is deleted";
  return alive.runnerWorks ? undefined : "stopped, not finished: its runner ended";
}
