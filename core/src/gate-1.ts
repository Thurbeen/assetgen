import type { BeforeWriting } from "./seen.ts";
import { estimate, forecastBatch, type RunEstimate, readHistory, type StartForecast } from "./estimate.ts";
import { designFile, PREVIEW_STAGE, picksOf, stagesFedBy, WAITS_FOR_A_RENTAL } from "./designs.ts";
import { parseBatch } from "./documents.ts";
import { own } from "./runner/files.ts";
import { isHeld, runnerLockName } from "./runner/lock.ts";
import { loadManifest, readReviews } from "./runner/plan.ts";
import { addToQueue, batchProblems, readQueue, Refusal, writeEntry } from "./runner/queue.ts";
import { recordReview } from "./runner/reviews.ts";
import { missingSetting, readSettings } from "./rental/settings.ts";
import type { Batch, QueueEntry } from "./runner/schema.ts";
import { type BatchA, batchA, CONCEPT } from "./workers/klein/index.ts";
import { type Brief, kleinAssetOf } from "./workers/klein/designs.ts";
import type { ProjectConfig } from "./project/index.ts";

export type BatchATemplate = Omit<BatchA, "assets" | "profile" | "round">;

export type DesignPick = {
  asset: string;
  round: string;
  design: number;
  by: string;
  words?: string | undefined;
  profile: ProjectConfig;
  batchA?: BatchATemplate;
  replace?: boolean;
  agentTask?: string;
  restore?: boolean;
  beforeWriting?: BeforeWriting | undefined;
};

export type Picked =
  | ({ review: ReturnType<typeof recordReview>; queued: QueueEntry } & StartForecast)
  | { review: ReturnType<typeof recordReview>; queued: null; waiting: string };

function refuseAnUnknownRestore(store: string, { asset, round, design, restore }: DesignPick) {
  if (!restore) return;
  const earlier = picksOf(asset, readReviews(store), loadManifest(store, asset));
  if (!earlier.some((pick) => pick.round === round && pick.design === design))
    throw new Refusal(`design ${design} of round ${round} is not an earlier pick of ${asset}`);
}

function refuseAnUnconfirmedReplace(store: string, { asset, round, design, replace }: DesignPick) {
  const [current] = picksOf(asset, readReviews(store), loadManifest(store, asset));
  if (!current?.started.length || replace || (current.round === round && current.design === design)) return;
  throw new Refusal(
    `design ${current.design} of round ${current.round} is the pick of ${asset} and already started ${current.started.join(", ")}: send replace to pick another; the earlier pick stays in the history and its outputs are kept`,
  );
}

const drawsConcepts = ({ batch }: QueueEntry) =>
  !batch.regenerates && batch.stages.some(({ stage }) => stage === CONCEPT);

const batchAOf = (entry: QueueEntry, asset: string) =>
  drawsConcepts(entry)
    ? entry.batch.assets.find(
        (spec) => spec.id === asset && (spec.approved ?? []).some((approval) => approval.stage === PREVIEW_STAGE),
      )
    : undefined;

const pinsOf = (spec: Batch["assets"][number] | undefined) =>
  Object.values(spec?.inputs ?? {}).flatMap((byName) => Object.values(byName).map((pin) => pin.sha256));

type BatchAPlace = { name: string; replaces?: QueueEntry; same?: QueueEntry; supersedes?: QueueEntry };

const STILL_DRAWS = new Set(["queued", "running", "waiting", "failed"]);

function batchAPlaceFor(store: string, base: string, asset: string, picked: string): BatchAPlace {
  const entries = readQueue(store);
  const manifest = loadManifest(store, asset);
  const newest = entries.findLast((entry) => batchAOf(entry, asset));
  const pins = newest ? pinsOf(batchAOf(newest, asset)) : [];
  const started = pins.some((sha256) => stagesFedBy(manifest, sha256).length > 0);
  const ownsIt = newest?.batch.assets.length === 1;
  if (newest && ownsIt && !started) return { name: newest.batch.name, replaces: newest };
  if (newest && pins.includes(picked)) return { name: newest.batch.name, same: newest };
  const supersedes = newest && ownsIt && STILL_DRAWS.has(newest.state) ? { supersedes: newest } : {};
  const taken = new Set(entries.map((entry) => entry.batch.name));
  for (let n = 1; ; n += 1) {
    const name = n === 1 ? base : `${base}-${n}`;
    if (!taken.has(name)) return { name, ...supersedes };
  }
}

const isRedoOf = (batchRound: string, round: string) => round.startsWith(`${batchRound}-`);

type Drawn = { asset: string; stage: string; round: string };

function specIn(store: string, { asset, stage }: Drawn, drew: (batchRound: string) => boolean) {
  return readQueue(store)
    .filter((entry) => drew(entry.batch.round) && entry.batch.stages.some((spec) => spec.stage === stage))
    .flatMap((entry) => entry.batch.assets)
    .findLast((candidate) => candidate.id === asset && candidate.brief !== undefined);
}

export const specOf = (store: string, drawn: Drawn) =>
  specIn(store, drawn, (batchRound) => batchRound === drawn.round) ??
  specIn(store, drawn, (batchRound) => isRedoOf(batchRound, drawn.round));

export const briefOf = (store: string, drawn: Drawn): Brief | undefined => specOf(store, drawn)?.brief;

function previewedAs(store: string, asset: string, round: string): { kind: string; brief: Brief } {
  const spec = specOf(store, { asset, stage: PREVIEW_STAGE, round });
  if (!spec?.brief)
    throw new Refusal(`no queued batch draws the designs of ${asset}: there is no gate 1 to pick at in round ${round}`);
  return { kind: spec.kind, brief: spec.brief };
}

function built(build: () => Batch): Batch {
  try {
    return build();
  } catch (error) {
    if (error instanceof Error && !(error instanceof Refusal)) throw new Refusal(error.message);
    throw error;
  }
}

function queuedBatchAOf(store: string, asset: string): string | undefined {
  const newest = readQueue(store).findLast((entry) => batchAOf(entry, asset));
  return newest && STILL_DRAWS.has(newest.state) ? newest.batch.name : undefined;
}

function batchAFor(
  template: BatchATemplate,
  name: string,
  { asset, round, profile }: DesignPick,
  kind: string,
  brief: Brief,
  reference: { file: string; sha256: string },
): Batch {
  const drawn = built(() =>
    batchA({ ...template, name, round, profile, assets: [{ ...kleinAssetOf(asset, kind, brief), reference }] }),
  );
  return parseBatch(
    { ...drawn, assets: drawn.assets.map((spec) => ({ ...spec, approved: [{ stage: PREVIEW_STAGE, round }] })) },
    "batch A",
  );
}

function pickedDesign(store: string, { asset, round, design }: DesignPick) {
  const file = `${PREVIEW_STAGE}/${round}/${designFile(design)}`;
  const preview = own(own(loadManifest(store, asset)?.rounds ?? {}, round)?.stages ?? {}, PREVIEW_STAGE);
  const sha256 = own(preview?.outputs ?? {}, file);
  if (!sha256) throw new Refusal(`${asset} has no design ${design} in round ${round}: there is nothing to pick`);
  return { file, sha256 };
}

export function pickEstimate(store: string, request: DesignPick): RunEstimate | null {
  const { batchA: template } = request;
  if (!template || missingSetting(readSettings(store).rentals)) return null;
  const { kind, brief } = previewedAs(store, request.asset, request.round);
  const batch = batchAFor(template, template.name, request, kind, brief, pickedDesign(store, request));
  return estimate(readHistory(store), batch.stages, batch.assets.length);
}

export function pickDesign(store: string, request: DesignPick): Picked {
  const { asset, round, design, by, words, batchA: template } = request;
  const { file, sha256 } = pickedDesign(store, request);
  const { kind, brief } = previewedAs(store, asset, round);
  refuseAnUnknownRestore(store, request);
  refuseAnUnconfirmedReplace(store, request);
  const pick = {
    asset,
    round,
    stage: PREVIEW_STAGE,
    decision: "approved",
    comment: `picked design ${design}`,
    by,
    ...(words ? { words } : {}),
  } as const;
  const how = { choosesOne: true, chosenFile: file, beforeWriting: request.beforeWriting };
  if (!template || missingSetting(readSettings(store).rentals)) {
    const queuedBefore = queuedBatchAOf(store, asset);
    if (queuedBefore)
      throw new Refusal(
        `batch ${queuedBefore} is queued with an earlier pick of ${asset} and cannot be replaced now: ${WAITS_FOR_A_RENTAL}`,
      );
    return {
      review: recordReview(store, pick, new Date(), how),
      queued: null,
      waiting: WAITS_FOR_A_RENTAL,
    };
  }
  const place = batchAPlaceFor(store, `${template.name}-${asset}`, asset, sha256);
  if (place.same)
    return {
      review: recordReview(store, pick, new Date(), how),
      queued: place.same,
    };
  const { name, replaces: earlier, supersedes } = place;
  const batch = batchAFor(template, name, request, kind, brief, { file, sha256 });
  if ((earlier || supersedes) && isHeld(runnerLockName(store)))
    throw new Refusal(
      `batch ${(earlier ?? supersedes)?.batch.name} is queued and a runner is working on the store: pick again once it stops`,
    );
  const problems = batchProblems(batch);
  if (problems.length) throw new Refusal(`batch A for ${asset} is refused: ${problems.join("; ")}`);
  const forecast = forecastBatch(store, batch, request.agentTask);
  const review = recordReview(store, pick, new Date(), how);
  if (supersedes)
    writeEntry(store, {
      ...supersedes,
      state: "stopped",
      stop: { reason: `replaced by the pick of design ${design} of round ${round}`, at: new Date().toISOString() },
    });
  if (!earlier) return { review, queued: addToQueue(store, batch, "batch A"), ...forecast };
  const queued: QueueEntry = { version: 2, state: "queued", added_at: new Date().toISOString(), batch };
  writeEntry(store, queued);
  return { review, queued, ...forecast };
}
