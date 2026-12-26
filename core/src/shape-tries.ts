import { texturedTry } from "./textured-try.ts";
import { readFileSync } from "node:fs";
import { parseBatch, type Review } from "./documents.ts";
import type { BatchBTemplate } from "./gate-2.ts";
import { own } from "./runner/files.ts";
import { isHeld, runnerLockName } from "./runner/lock.ts";
import { isProduced, loadManifest, reviewedAsset } from "./runner/plan.ts";
import { jobsOf } from "./queued-work.ts";
import { forecastBatch, type StartForecast } from "./estimate.ts";
import { readQueue, Refusal, writeEntry } from "./runner/queue.ts";
import { recordReview } from "./runner/reviews.ts";
import type { QueueEntry, Worker } from "./runner/schema.ts";
import type { BeforeWriting } from "./seen.ts";
import { SHAPE_STAGE, TEXTURE_STAGE, TRY_INPUT, WINNER_STAGE } from "./seeds.ts";
import { fileIn } from "./bulk.ts";

export { SHAPE_STAGE, TEXTURE_STAGE, WINNER_STAGE };

export type TryScore = { try: number; mesh: string; score: number; views: Record<string, number> };
export type TryScores = { automatic: number; tries: TryScore[] };

export const winnerWorker = (): Worker => ({
  transport: { kind: "in-process", stage: WINNER_STAGE },
  tool: { name: "thurcast-winner", version: "1.0.0" },
  image: null,
  variants: { default: { min_vram_mib: 0 } },
});

export type ShapeTriesBatch = {
  name: string;
  project: string;
  round: string;
  tries: number;
  shape: Worker;
  texture: Worker;
};

export const batchBTemplate = ({ name, project, round, tries, shape, texture }: ShapeTriesBatch): BatchBTemplate => ({
  version: 2,
  name,
  project,
  round,
  workers: { [SHAPE_STAGE]: shape, [WINNER_STAGE]: winnerWorker(), [TEXTURE_STAGE]: texture },
  stages: [
    { stage: SHAPE_STAGE, worker: SHAPE_STAGE, needs: [], params: { tries }, gate: "checks", placement: "rented" },
    { stage: WINNER_STAGE, worker: WINNER_STAGE, needs: [SHAPE_STAGE], params: {}, gate: "owner", placement: "local" },
    {
      stage: TEXTURE_STAGE,
      worker: TEXTURE_STAGE,
      needs: [WINNER_STAGE],
      params: {},
      gate: "checks",
      placement: "rented",
    },
  ],
});

export type WinnerApproval = {
  asset: string;
  round: string;
  pick: number | undefined;
  by: string;
  words?: string | undefined;
  comment?: string;
  agentTask?: string;
  beforeWriting?: BeforeWriting | undefined;
};

function batchOfTheWinner(store: string, asset: string, round: string, madeBy: string | undefined): QueueEntry {
  const candidates = readQueue(store).filter(
    ({ batch }) =>
      batch.stages.some((stage) => stage.stage === WINNER_STAGE) && batch.assets.some((spec) => spec.id === asset),
  );
  const known = reviewedAsset(store, asset);
  const holdsIt = (entry: QueueEntry) =>
    known !== undefined &&
    jobsOf(store, entry, known.manifest, known.decisions).some(
      (plan) => plan.kind === "done" && plan.stage === WINNER_STAGE && plan.round === round,
    );
  const isTheMaker = ({ batch }: QueueEntry) => batch.name === madeBy;
  const holders = candidates.filter(holdsIt).sort((a, b) => Number(isTheMaker(b)) - Number(isTheMaker(a)));
  const entry = holders.find(({ state }) => state !== "stopped") ?? holders[0] ?? candidates.find(isTheMaker);
  if (!entry)
    throw new Refusal(`no queued batch picks the winner of ${asset} in round ${round}: there is no batch B to approve`);
  return entry;
}

export function approveWinner(
  store: string,
  { asset, round, pick, by, comment, words, agentTask, beforeWriting }: WinnerApproval,
): { review: Review; queued: QueueEntry; winner: number } & StartForecast {
  const manifest = loadManifest(store, asset);
  const record = own(own(manifest?.rounds ?? {}, round)?.stages ?? {}, WINNER_STAGE);
  if (!record || !isProduced(record))
    throw new Refusal(`${asset} has no produced winner in round ${round}: there are no scored tries to choose from`);
  const scoresFile = Object.keys(record.outputs).find((path) => path.endsWith("/scores.json"));
  if (!scoresFile) throw new Refusal(`the winner of ${asset} in round ${round} wrote no scores.json`);
  const scores = JSON.parse(readFileSync(fileIn(store, `${asset}/${scoresFile}`), "utf8")) as TryScores;
  const winner = pick ?? scores.automatic;
  const chosen = scores.tries.find((entry) => entry.try === winner);
  if (!chosen)
    throw new Refusal(
      `${asset} has no try ${winner}: pick one of ${scores.tries.map((entry) => entry.try).join(", ")}`,
    );
  const meshInput = `${SHAPE_STAGE}/${chosen.mesh}`;
  const meshSha256 = record.inputs[meshInput];
  const meshFile = Object.values(manifest?.rounds ?? {})
    .flatMap((each) => Object.entries(own(each.stages, SHAPE_STAGE)?.outputs ?? {}))
    .find(([path, sha256]) => path.endsWith(`/${chosen.mesh}`) && sha256 === meshSha256)?.[0];
  if (!meshSha256 || !meshFile) throw new Refusal(`the mesh of try ${winner} of ${asset} is not in its shape stage`);
  const ran = texturedTry(manifest);
  if (ran) throw new Refusal(`the texture of ${asset} already ran for ${ran}: exactly one texture job runs per asset`);
  const entry = batchOfTheWinner(store, asset, round, record.run?.batch);
  if (isHeld(runnerLockName(store)))
    throw new Refusal(`a runner is working on the store: approve the winner of ${asset} again once it stops`);
  const automatic =
    winner === scores.automatic
      ? `automatic try ${winner}`
      : `picked try ${winner} over the automatic try ${scores.automatic}`;
  const batch = parseBatch(
    {
      ...entry.batch,
      assets: entry.batch.assets.map((spec) => {
        if (spec.id !== asset) return spec;
        const pinned = Object.entries(own(spec.inputs ?? {}, TEXTURE_STAGE) ?? {}).filter(
          ([name]) => !TRY_INPUT.test(name),
        );
        return {
          ...spec,
          inputs: {
            ...spec.inputs,
            [TEXTURE_STAGE]: Object.fromEntries([...pinned, [meshInput, { file: meshFile, sha256: meshSha256 }]]),
          },
        };
      }),
    },
    "batch B",
  );
  const forecast = forecastBatch(store, batch, agentTask);
  const queued: QueueEntry = { ...entry, state: entry.state === "stopped" ? "stopped" : "queued", batch };
  const review = recordReview(
    store,
    {
      asset,
      round,
      stage: WINNER_STAGE,
      decision: "approved",
      comment: comment?.trim() ? `${automatic}: ${comment.trim()}` : automatic,
      by,
      ...(words ? { words } : {}),
    },
    new Date(),
    { choosesOne: true, beforeWriting },
  );
  writeEntry(store, queued);
  return { review, queued, winner, ...forecast };
}
