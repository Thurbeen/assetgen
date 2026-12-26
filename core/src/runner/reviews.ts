import { join } from "node:path";
import { queueDueRounds } from "../adapters.ts";
import { parseReviews, type Review } from "../documents.ts";
import { own, writeJsonAtomic } from "./files.ts";
import { isProduced, loadManifest, readReviews } from "./plan.ts";
import { designsIn, PREVIEW_STAGE } from "../designs.ts";
import { GATE_2_STAGE, seedsOf, WINNER_STAGE } from "../seeds.ts";
import { assertRunnerStore, PIPELINE, Refusal } from "./queue.ts";
import { keepApprovedImages } from "../bulk.ts";
import { isAnAgentsChoice } from "../decided-by.ts";

export type ReviewRequest = Pick<Review, "asset" | "round" | "stage" | "decision" | "comment" | "by">;

export function recordReview(
  store: string,
  request: ReviewRequest,
  at = new Date(),
  { choosesOne = false }: { choosesOne?: boolean } = {},
): Review {
  assertRunnerStore(store);
  const record = own(own(loadManifest(store, request.asset)?.rounds ?? {}, request.round)?.stages ?? {}, request.stage);
  const picksFromARedoneRound = choosesOne && request.stage === PREVIEW_STAGE && record?.state === "redo";
  if (!record || !(isProduced(record) || picksFromARedoneRound))
    throw new Refusal(
      `${request.asset} has no produced ${request.stage} in round ${request.round}: there is nothing to review`,
    );
  const choosesASeed = request.stage === GATE_2_STAGE && seedsOf(Object.keys(record.outputs)).size > 1;
  const approves = request.decision !== "redo" && !choosesOne;
  if (choosesASeed && approves)
    throw new Refusal(
      `gate 2 of ${request.asset} is approved with its kept seed: thurcast gate-2 approve ${request.asset} ${request.round} <batch B template> --seed <n>`,
    );
  if (request.stage === WINNER_STAGE && approves)
    throw new Refusal(
      `the winner of ${request.asset} is approved with its try: thurcast winner approve ${request.asset} ${request.round} [--try <n>]`,
    );
  if (request.stage === PREVIEW_STAGE && designsIn(Object.keys(record.outputs)) > 1 && approves)
    throw new Refusal(`gate 1 of ${request.asset} is approved by picking one of its designs on the dashboard`);
  if (request.decision === "redo" && !request.comment.trim())
    throw new Refusal("a redo needs a comment that says what to change");
  const entry: Review = { ...request, outputs: { ...record.outputs }, at: at.toISOString() };
  const path = join(store, PIPELINE, "reviews.json");
  writeJsonAtomic(path, parseReviews({ version: 2, entries: [...readReviews(store), entry] }, path));
  if (entry.decision === "approved" && !isAnAgentsChoice(entry)) {
    keepApprovedImages(store, request.asset, Object.keys(entry.outputs));
    queueDueRounds(store, at);
  }
  return entry;
}
