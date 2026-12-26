import { parseBatch, type Review } from "./documents.ts";
import { own } from "./runner/files.ts";
import { fileWithinRound, loadManifest } from "./runner/plan.ts";
import { forecastBatch, type StartForecast } from "./estimate.ts";
import { addToQueue, batchProblems, readQueue, Refusal, writeEntry } from "./runner/queue.ts";
import { isHeld, runnerLockName } from "./runner/lock.ts";
import { recordReview } from "./runner/reviews.ts";
import type { BeforeWriting } from "./seen.ts";
import { GATE_2_STAGE, seedOf, TRY_INPUT } from "./seeds.ts";
import { texturedTry } from "./textured-try.ts";
import type { Batch, QueueEntry } from "./runner/schema.ts";
import { HQ_SEEDS } from "./workers/klein/index.ts";

export type BatchBTemplate = Omit<Batch, "assets">;

export type Gate2Approval = {
  asset: string;
  round: string;
  seed: number | undefined;
  by: string;
  words?: string | undefined;
  comment?: string;
  batchB: BatchBTemplate;
  agentTask?: string;
  beforeWriting?: BeforeWriting | undefined;
};

function kindOf(store: string, asset: string): string {
  const spec = readQueue(store)
    .filter((entry) => entry.batch.stages.some((stage) => stage.stage === GATE_2_STAGE))
    .flatMap((entry) => entry.batch.assets)
    .find((candidate) => candidate.id === asset);
  if (!spec) throw new Refusal(`no queued batch cuts out ${asset}: there is no gate 2 to approve`);
  return spec.kind;
}

export function approveGate2(
  store: string,
  { asset, round, seed, by, comment, words, batchB, agentTask, beforeWriting }: Gate2Approval,
): { review: Review; queued: QueueEntry } & StartForecast {
  const textured = texturedTry(loadManifest(store, asset));
  if (textured)
    throw new Refusal(
      `the texture of ${asset} already ran for ${textured}: gate 2 cannot change the seed now, since exactly one texture job runs per asset`,
    );
  if (seed === undefined)
    throw new Refusal(
      `the approval of gate 2 for ${asset} names no kept seed: name one of 1 to ${HQ_SEEDS}, the HQ concept that goes on to batch B`,
    );
  const cutout = own(own(loadManifest(store, asset)?.rounds ?? {}, round)?.stages ?? {}, GATE_2_STAGE);
  const kept = Object.entries(cutout?.outputs ?? {}).filter(([path]) => seedOf(path) === `seed-${seed}`);
  if (kept.length === 0)
    throw new Refusal(`${asset} has no cutout of seed ${seed} in round ${round}: there is nothing to keep`);
  const keptInputs = Object.fromEntries(
    kept.map(([path, sha256]) => [`${GATE_2_STAGE}/${fileWithinRound(path)}`, { file: path, sha256 }]),
  );
  const name = `${batchB.name}-${asset}`;
  const earlier = readQueue(store).find((entry) => entry.batch.name === name);
  const pickedTries = (stage: string) =>
    Object.fromEntries(
      Object.entries(own(earlier?.batch.assets.find((spec) => spec.id === asset)?.inputs ?? {}, stage) ?? {}).filter(
        ([input]) => TRY_INPUT.test(input),
      ),
    );
  const batch = parseBatch(
    {
      ...batchB,
      name,
      assets: [
        {
          id: asset,
          kind: kindOf(store, asset),
          params: {},
          inputs: Object.fromEntries(
            batchB.stages.map(({ stage }) => [stage, { ...keptInputs, ...pickedTries(stage) }]),
          ),
          approved: [{ stage: GATE_2_STAGE, round }],
        },
      ],
    },
    "batch B",
  );
  if (earlier && isHeld(runnerLockName(store)))
    throw new Refusal(
      `batch ${batch.name} is queued and a runner is working on the store: approve gate 2 of ${asset} again once it stops`,
    );
  const problems = batchProblems(batch);
  if (problems.length) throw new Refusal(`batch B for ${asset} is refused: ${problems.join("; ")}`);
  const forecast = forecastBatch(store, batch, agentTask);
  const review = recordReview(
    store,
    {
      asset,
      round,
      stage: GATE_2_STAGE,
      decision: "approved",
      comment: comment?.trim() ? `kept seed ${seed}: ${comment.trim()}` : `kept seed ${seed}`,
      by,
      ...(words ? { words } : {}),
    },
    new Date(),
    { choosesOne: true, beforeWriting },
  );
  if (!earlier) return { review, queued: addToQueue(store, batch, "batch B"), ...forecast };
  const queued: QueueEntry = {
    ...(earlier.state === "stopped" ? earlier : { version: 2, state: "queued" }),
    added_at: new Date().toISOString(),
    batch,
  };
  writeEntry(store, queued);
  return { review, queued, ...forecast };
}
