import { isDeepStrictEqual } from "node:util";
import { queueDueRounds } from "../adapters.ts";
import { own } from "./files.ts";
import { isProduced, loadManifest } from "./plan.ts";
import { appendReviews, isTheSameEntry, type NotedReview, overwrittenIn, readReviews } from "./review-log.ts";
import { designsIn, PREVIEW_STAGE } from "../designs.ts";
import { endOf } from "../versions.ts";
import { GATE_2_STAGE, seedsOf, WINNER_STAGE } from "../seeds.ts";
import { whatChangedOnDisk } from "../files-as-made.ts";
import { withReviewsLocked } from "./reviews-lock.ts";
import { assertRunnerStore, Refusal } from "./queue.ts";
import { imagesToKeep, keepApprovedImages } from "../bulk.ts";
import { isAnAgentsChoice } from "../decided-by.ts";
import type { BeforeWriting } from "../seen.ts";

export type ReviewRequest = Pick<
  NotedReview,
  "asset" | "round" | "stage" | "decision" | "comment" | "by" | "call" | "words"
>;

export type NotCopied = { not_copied?: string };
export type NotQueued = { rounds_not_queued?: string };

export function copyItsImages(store: string, { asset, outputs }: Pick<NotedReview, "asset" | "outputs">): NotCopied {
  try {
    keepApprovedImages(store, asset, outputs);
    return {};
  } catch (error) {
    return { not_copied: (error as Error).message };
  }
}

export const recordReview = (...given: Parameters<typeof judgedReview>): NotedReview & NotCopied & NotQueued => {
  const [store, request, at = new Date(), how] = given;
  const judged = judgedReview(store, request, at, how);
  const { entry, ...notQueued } = withReviewsLocked(store, () => {
    const { outputs } = judgedReview(store, request, at, { ...how, filesAreChecked: true });
    if (!isDeepStrictEqual(outputs, judged.outputs))
      throw new Refusal(`${judged.asset} was drawn again meanwhile; nothing changed`);
    const canRunAgain = judged.decision === "redo" && !how?.choosesOne;
    const same = canRunAgain ? undefined : theSameDecision(store, judged);
    const recorded = same && (how?.choosesOne || !isAnythingOpenSince(store, same)) ? same : undefined;
    if (recorded) return { entry: recorded, ...queueRoundsAfter(store, recorded, at) };
    const { lost, ...kept } = keepReviews(store, [judged]);
    if (lost.length) throw new Refusal(`the decision on ${judged.asset} was ${overwrittenIn("the reviews")}`);
    return { entry: judged, ...kept };
  });
  return { ...entry, ...notQueued, ...(isAnApproval(entry) ? copyItsImages(store, entry) : {}) };
};

function theSameDecision(store: string, { at: _at, ...asked }: NotedReview): NotedReview | undefined {
  const last = readReviews(store).findLast(({ asset, stage }) => asset === asked.asset && stage === asked.stage);
  if (!last) return undefined;
  const { at: _lastAt, ...leading } = last;
  return isDeepStrictEqual(leading, asked) ? last : undefined;
}

const ENDED_BADLY = new Set(["failed", "produced", "stopped"]);

function isAnythingOpenSince(store: string, { asset, at }: NotedReview): boolean {
  const isSince = (time: string | undefined) => time !== undefined && Date.parse(time) >= Date.parse(at);
  const records = Object.values(loadManifest(store, asset)?.rounds ?? {}).flatMap(({ stages }) =>
    Object.values(stages),
  );
  return (
    records.some((record) => ENDED_BADLY.has(record.state) && isSince(endOf(record))) ||
    readReviews(store).some((entry) => entry.asset === asset && entry.decision === "redo" && isSince(entry.at))
  );
}

const isAnApproval = (entry: NotedReview) => entry.decision === "approved" && !isAnAgentsChoice(entry);

export function keepReviews(store: string, entries: NotedReview[]): { lost: NotedReview[] } & NotQueued {
  if (entries.length === 0) return { lost: [] };
  const withItsCopies = (entry: NotedReview): NotedReview =>
    entry.call && isAnApproval(entry)
      ? { ...entry, copied: imagesToKeep(store, entry.asset, Object.keys(entry.outputs)) }
      : entry;
  const { lost } = appendReviews(store, entries.map(withItsCopies));
  const last = entries.findLast((entry) => isAnApproval(entry) && !lost.some(isTheSameEntry(entry)));
  return { lost, ...(last ? queueRoundsAfter(store, last, new Date(last.at)) : {}) };
}

function queueRoundsAfter(store: string, approval: NotedReview, at: Date): NotQueued {
  try {
    if (isAnApproval(approval)) queueDueRounds(store, at);
    return {};
  } catch (error) {
    return { rounds_not_queued: (error as Error).message };
  }
}

type HowToRecord = {
  choosesOne?: boolean;
  chosenFile?: string;
  beforeWriting?: BeforeWriting | undefined;
  filesAreChecked?: boolean;
};

export function judgedReview(
  store: string,
  request: ReviewRequest,
  at = new Date(),
  { choosesOne = false, chosenFile, beforeWriting, filesAreChecked = false }: HowToRecord = {},
): NotedReview {
  assertRunnerStore(store);
  const record = own(own(loadManifest(store, request.asset)?.rounds ?? {}, request.round)?.stages ?? {}, request.stage);
  const picksFromARedoneRound = choosesOne && request.stage === PREVIEW_STAGE && record?.state === "redo";
  if (!record || !(isProduced(record) || picksFromARedoneRound))
    throw new Refusal(
      `${request.asset} has no produced ${request.stage} in round ${request.round}: there is nothing to review`,
    );
  beforeWriting?.(record.outputs);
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
  const decided = Object.entries(record.outputs).filter(([path]) => !chosenFile || path === chosenFile);
  const changed = filesAreChecked ? undefined : whatChangedOnDisk(store, request.asset, Object.fromEntries(decided));
  const isRedo = request.decision === "redo";
  if (changed && !isRedo) throw new Refusal(`${request.asset} cannot be approved: ${changed}`);
  return {
    ...request,
    outputs: { ...record.outputs },
    at: at.toISOString(),
    ...(changed && isRedo ? { file_was_lost: true } : {}),
  };
}
