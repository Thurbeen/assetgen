import { join } from "node:path";
import { parseReviews, type Review } from "../documents.ts";
import { own, writeJsonAtomic } from "./files.ts";
import { isProduced, loadManifest, readReviews } from "./plan.ts";
import { seedsOf } from "../seeds.ts";
import { assertRunnerStore, PIPELINE, Refusal } from "./queue.ts";

export type ReviewRequest = Pick<Review, "asset" | "round" | "stage" | "decision" | "comment" | "by">;

export const GATE_2_STAGE = "cutout";

export function recordReview(
  store: string,
  request: ReviewRequest,
  at = new Date(),
  { keepsASeed = false }: { keepsASeed?: boolean } = {},
): Review {
  assertRunnerStore(store);
  const record = own(own(loadManifest(store, request.asset)?.rounds ?? {}, request.round)?.stages ?? {}, request.stage);
  if (!record || !isProduced(record))
    throw new Refusal(
      `${request.asset} has no produced ${request.stage} in round ${request.round}: there is nothing to review`,
    );
  const choosesASeed = request.stage === GATE_2_STAGE && seedsOf(Object.keys(record.outputs)).size > 1;
  if (choosesASeed && request.decision !== "redo" && !keepsASeed)
    throw new Refusal(
      `gate 2 of ${request.asset} is approved with its kept seed: assetgen gate-2 approve ${request.asset} ${request.round} <batch B template> --seed <n>`,
    );
  if (request.decision === "redo" && !request.comment.trim())
    throw new Refusal("a redo needs a comment that says what to change");
  const entry: Review = { ...request, outputs: { ...record.outputs }, at: at.toISOString() };
  const path = join(store, PIPELINE, "reviews.json");
  writeJsonAtomic(path, parseReviews({ version: 2, entries: [...readReviews(store), entry] }, path));
  return entry;
}
