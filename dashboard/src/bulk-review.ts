import { setImmediate } from "node:timers/promises";
import { ContractError } from "../../core/src/contract.ts";
import { estimate, readHistory, redoStages } from "../../core/src/estimate.ts";
import { readQueue, Refusal } from "../../core/src/runner/queue.ts";
import type { Config } from "./config.ts";
import { IMAGE_REVIEW } from "./inbox.ts";
import { recordDecision, Refused } from "./review.ts";
import { stageReview } from "./steps.ts";

type Group = {
  decision: string;
  round: string;
  stage: string;
  assets: string[];
  seen?: Record<string, unknown>;
  seed?: unknown;
  try?: unknown;
};
type Image = { asset: string; round: string; stage: string };

const isText = (value: unknown): value is string => typeof value === "string";

const isGroup = (value: unknown): value is Group => {
  const group = (value ?? {}) as Record<string, unknown>;
  return (
    [group.decision, group.round, group.stage].every(isText) &&
    Array.isArray(group.assets) &&
    group.assets.every(isText)
  );
};

function requestOf(body: unknown): { groups: Group[]; comment: string } {
  const { groups, comment = "" } = (body ?? {}) as { groups?: unknown; comment?: unknown };
  if (!Array.isArray(groups) || !groups.every(isGroup) || !isText(comment))
    throw new Refused(400, "send groups, each with a decision, a round, a stage and its assets, and a comment as text");
  return { groups, comment };
}

const recordOne = (config: Config, group: Group, asset: string, comment: string) => {
  const { assets: _, seen: seenByAsset, ...shared } = group;
  const seen = seenByAsset?.[asset];
  return group.stage === IMAGE_REVIEW
    ? recordDecision(config, {
        asset,
        round: group.round,
        seen,
        ...(group.decision === "approved" ? { decision: "approve" } : { decision: "comment", text: comment }),
      })
    : stageReview(config, { ...shared, asset, comment, seen });
};

function reasonOf(error: unknown): string {
  if (error instanceof Refused) return error.message;
  console.error(error);
  return "internal error";
}

const isHeldByAnother = (error: unknown) => error instanceof Refused && error.status === 503;

async function recordAll(config: Config, { groups, comment }: ReturnType<typeof requestOf>) {
  const failed: (Image & { error: string })[] = [];
  const not_copied: string[] = [];
  let recorded = 0;
  for (const group of groups)
    for (const asset of group.assets)
      try {
        const answer: object = await recordOne(config, group, asset, comment);
        if ("not_copied" in answer) not_copied.push(String(answer.not_copied));
        recorded++;
      } catch (error) {
        if (isHeldByAnother(error) && recorded + failed.length === 0) throw error;
        failed.push({ asset, round: group.round, stage: group.stage, error: reasonOf(error) });
      } finally {
        await setImmediate();
      }
  return { recorded, failed, ...(not_copied.length ? { not_copied } : {}) };
}

const writing = new Map<string, Promise<unknown>>();

export const bulkReviewsWritten = async (config: Config) => {
  await writing.get(config.store);
};

export function bulkReview(config: Config, body: unknown, agentTask?: string) {
  if (agentTask) throw new Refused(403, "only the Review page sends many decisions at once: send one at a time");
  const request = requestOf(body);
  const written = bulkReviewsWritten(config).then(() => recordAll(config, request));
  writing.set(
    config.store,
    written.catch(() => undefined),
  );
  return written;
}

export function bulkEstimate(config: Config, body: unknown) {
  const { groups } = requestOf(body);
  try {
    const history = readHistory(config.store);
    const queue = readQueue(config.store);
    const alike = new Map<string, { stages: ReturnType<typeof redoStages>; assets: number }>();
    for (const { stage, assets } of groups)
      for (const asset of stage === IMAGE_REVIEW ? [] : assets) {
        const stages = redoStages(config.store, asset, stage, queue);
        const key = JSON.stringify(stages);
        alike.set(key, { stages, assets: (alike.get(key)?.assets ?? 0) + 1 });
      }
    return { estimates: [...alike.values()].flatMap(({ stages, assets }) => estimate(history, stages, assets) ?? []) };
  } catch (error) {
    if (error instanceof Refusal || error instanceof ContractError) throw new Refused(409, error.message);
    throw error;
  }
}
