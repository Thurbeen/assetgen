import { basename } from "node:path";
import { parseBatch, type Review } from "./documents.ts";
import { own } from "./runner/files.ts";
import { fileWithinRound, loadManifest } from "./runner/plan.ts";
import { addToQueue, batchProblems, readQueue, Refusal } from "./runner/queue.ts";
import { recordReview } from "./runner/reviews.ts";
import type { Batch, QueueEntry } from "./runner/schema.ts";
import { GATE_2_STAGE, HQ_SEEDS } from "./workers/klein/index.ts";

export type BatchBTemplate = Omit<Batch, "assets">;

export type Gate2Approval = {
  asset: string;
  round: string;
  seed: number | undefined;
  by: string;
  batchB: BatchBTemplate;
};

function isOfSeed(path: string, seed: number): boolean {
  const file = basename(path);
  return file.startsWith(`seed-${seed}.`) || file.startsWith(`seed-${seed}-`);
}

function kindOf(store: string, asset: string): string {
  const spec = readQueue(store)
    .flatMap((entry) => entry.batch.assets)
    .find((candidate) => candidate.id === asset);
  if (!spec) throw new Refusal(`no queued batch names ${asset}: there is no gate 2 to approve`);
  return spec.kind;
}

export function approveGate2(
  store: string,
  { asset, round, seed, by, batchB }: Gate2Approval,
): { review: Review; queued: QueueEntry } {
  if (seed === undefined)
    throw new Refusal(
      `the approval of gate 2 for ${asset} names no kept seed: name one of 1 to ${HQ_SEEDS}, the HQ concept that goes on to batch B`,
    );
  const cutout = own(own(loadManifest(store, asset)?.rounds ?? {}, round)?.stages ?? {}, GATE_2_STAGE);
  const kept = Object.entries(cutout?.outputs ?? {}).filter(([path]) => isOfSeed(path, seed));
  if (kept.length === 0)
    throw new Refusal(`${asset} has no cutout of seed ${seed} in round ${round}: there is nothing to keep`);
  const [first] = batchB.stages;
  const batch = parseBatch(
    {
      ...batchB,
      name: `${batchB.name}-${asset}`,
      assets: [
        {
          id: asset,
          kind: kindOf(store, asset),
          params: {},
          inputs: first
            ? {
                [first.stage]: Object.fromEntries(
                  kept.map(([path, sha256]) => [`${GATE_2_STAGE}/${fileWithinRound(path)}`, { file: path, sha256 }]),
                ),
              }
            : {},
          approved: [{ stage: GATE_2_STAGE, round }],
        },
      ],
    },
    "batch B",
  );
  if (readQueue(store).some((entry) => entry.batch.name === batch.name))
    throw new Refusal(`batch ${batch.name} is already in the queue: gate 2 of ${asset} was approved before`);
  const problems = batchProblems(batch);
  if (problems.length) throw new Refusal(`batch B for ${asset} is refused: ${problems.join("; ")}`);
  const review = recordReview(store, {
    asset,
    round,
    stage: GATE_2_STAGE,
    decision: "approved",
    comment: `kept seed ${seed}`,
    by,
  });
  return { review, queued: addToQueue(store, batch, "batch B") };
}
