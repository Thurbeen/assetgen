import { createHash } from "node:crypto";
import { WILL_RUN } from "./added-model.ts";
import type { Manifest, StageRecord } from "./documents.ts";
import { own } from "./runner/files.ts";
import {
  asRecorded,
  entryProblems,
  GATE_NEEDS,
  planBatch,
  RANK,
  type Reviewed,
  type StagePlan,
  type Todo,
} from "./runner/plan.ts";
import type { GatedSteps } from "./review-asks.ts";
import { Refusal } from "./runner/queue.ts";
import type { QueueEntry } from "./runner/schema.ts";

const NOT_MADE_YET = createHash("sha256").update("not made yet").digest("hex");

const assumedOutputs = (stage: string, round: string) => ({ [`${stage}/${round}/not-made-yet`]: NOT_MADE_YET });

const assumedMade = ({ batch, key, identity, stage, round }: StagePlan & Todo): StageRecord => ({
  state: "checked",
  job_key: key,
  inputs: identity.inputs,
  params: identity.params,
  tool: identity.tool,
  image: identity.image,
  outputs: assumedOutputs(stage, round),
  metrics: {},
  provenance: { model_revision: null, tool_versions: {}, seed: null, assetgen_commit: "" },
  run: { batch: batch.name },
});

function jobsOf(store: string, { batch }: QueueEntry, manifest: Manifest, decisions: Reviewed["decisions"]) {
  const forThisAsset = { ...batch, assets: batch.assets.filter(({ id }) => id === manifest.id) };
  try {
    return planBatch(store, forThisAsset, new Map([[manifest.id, manifest]]), decisions, new Map(), asRecorded);
  } catch (error) {
    if (error instanceof Refusal) return [];
    throw error;
  }
}

type EachRecord = (record: StageRecord, stage: string, round: string) => StageRecord;

function withRecords(manifest: Manifest, change: EachRecord): Manifest {
  const rounds = Object.entries(manifest.rounds).map(([name, round]) => {
    const stages = Object.entries(round.stages).map(([stage, record]) => [stage, change(record, stage, name)]);
    return [name, { ...round, stages: Object.fromEntries(stages) }];
  });
  return { ...manifest, rounds: Object.fromEntries(rounds) };
}

const runningAssumedMade = (manifest: Manifest): Manifest =>
  withRecords(manifest, (record, stage, round) =>
    record.state === "running" ? { ...record, state: "checked", outputs: assumedOutputs(stage, round) } : record,
  );

const withoutAssumptions = (planned: Manifest, stored: Manifest): Manifest =>
  withRecords(planned, (record, stage, round) => {
    if (!Object.values(record.outputs).includes(NOT_MADE_YET)) return record;
    const before = own(own(stored.rounds, round)?.stages ?? {}, stage);
    return before?.state === "running" ? before : { ...record, state: "queued", outputs: {} };
  });

function noEarlierThanRecorded(addedAt: string, { rounds }: Manifest): string {
  const recorded = Object.values(rounds).flatMap(({ created_at, stages }) => [
    created_at,
    ...Object.values(stages).flatMap(({ run }) => run?.started_at ?? []),
  ]);
  return [addedAt, ...recorded].reduce((latest, at) => (Date.parse(at) > Date.parse(latest) ? at : latest));
}

function withPlan(manifest: Manifest, plan: StagePlan, entry: QueueEntry): Manifest {
  if (plan.kind !== "runnable" || plan.inputs.some(({ sha256 }) => sha256 === NOT_MADE_YET)) return manifest;
  const wasTriedByIt = entry.state !== "queued" && plan.previous?.run?.batch === entry.batch.name;
  const isTriedAgain = plan.previous?.state === "failed" && !wasTriedByIt;
  if (plan.previous && !isTriedAgain) return manifest;
  const round = own(manifest.rounds, plan.round) ?? {
    created_at: noEarlierThanRecorded(entry.added_at, manifest),
    version: plan.version,
    ...(plan.redo ? { redo_of: plan.redo.of, comment: plan.redo.comment } : {}),
    stages: {},
  };
  const stages = { ...round.stages, [plan.stage]: assumedMade(plan) };
  return { ...manifest, rounds: { ...manifest.rounds, [plan.round]: { ...round, stages } } };
}

export const withQueuedWork = (
  store: string,
  manifest: Manifest,
  decisions: Reviewed["decisions"],
  entries: QueueEntry[],
): Manifest =>
  withoutAssumptions(
    entries
      .filter(({ state }) => WILL_RUN.has(state))
      .reduce(
        (known, entry) =>
          jobsOf(store, entry, known, decisions).reduce((next, plan) => withPlan(next, plan, entry), known),
        runningAssumedMade(manifest),
      ),
    manifest,
  );

export function gatedSteps(
  store: string,
  manifest: Manifest,
  decisions: Reviewed["decisions"],
  entries: QueueEntry[],
): GatedSteps {
  const gated = entries
    .filter(({ batch }) => entryProblems(store, batch).length === 0)
    .flatMap((entry) =>
      jobsOf(store, entry, manifest, decisions).flatMap((plan) => {
        if (plan.kind !== "done" || RANK[plan.record.state] < RANK.checked) return [];
        const gate = entry.batch.stages.find(({ stage }) => stage === plan.stage)?.gate ?? "checks";
        const isSettled = RANK[plan.record.state] >= RANK[GATE_NEEDS[gate]];
        return [{ round: plan.round, stage: plan.stage, isSettled, isStopped: entry.state === "stopped" }];
      }),
    );
  return {
    waiting: gated.filter(({ isSettled, isStopped }) => !isSettled && !isStopped),
    settled: gated.filter(({ isSettled }) => isSettled),
  };
}
