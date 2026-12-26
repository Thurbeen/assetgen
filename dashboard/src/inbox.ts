import { isAnAgentsChoice } from "../../core/src/decided-by.ts";
import { designFile, pickedBy } from "../../core/src/designs.ts";
import type { Review } from "../../core/src/documents.ts";
import { recordedSteps } from "../../core/src/recorded-steps.ts";
import { type ResultType, typeOfStage } from "../../core/src/result-type.ts";
import { loadManifest, readReviews } from "../../core/src/runner/plan.ts";
import { readQueue } from "../../core/src/runner/queue.ts";
import { mediaOf } from "../../core/src/steps.ts";
import { readingManifestsOnce } from "../../core/src/store.ts";
import type { Config } from "./config.ts";
import { asksAboutFailed, makesAModelIn } from "./failed-on-review.ts";
import { type DrawnFrom, drawnFrom, picturesIn } from "./drawn-from.ts";
import { type ModelPreview, previewsInStore } from "./model-previews.ts";
import { type PictureFile, widestOf } from "./picture-size.ts";
import { type Decision, type ReviewItem, reviewState, viewsDecided } from "./review.ts";
import { missingFileOf } from "./missing-files.ts";
import { isFailed, type Placed, rowsOf } from "./standing.ts";
import { steps } from "./steps.ts";
import { type DecidedToo, isSameStep, type NotAsked } from "../../core/src/review-asks.ts";
import { isLeftOut, waitsForAPerson, waitsInReview } from "../../core/src/undecided.ts";

export type Modelled = { model?: string; preview?: ModelPreview };
export type InboxItem = {
  asset: string;
  kind: string;
  type: ResultType;
  batch: string;
  round: string;
  stage: string;
  gate: string;
  at: string | null;
  width: number | null;
  height: number | null;
  decidesToo?: (DecidedToo & { picture: string | null })[];
} & Modelled &
  DrawnFrom;
export type ReplacedItem = InboxItem & Pick<NotAsked, "version" | "why"> & { missing?: string };
export type DecidedImage = {
  asset: string;
  type: ResultType;
  round: string;
  stage: string;
  picture: string | null;
  decision: Review["decision"];
  by: string | null;
  at: string;
  note: string;
  waitsForARun?: true;
} & Modelled;
export type FailedImage = {
  asset: string;
  type: ResultType;
  batch: string;
  round: string;
  stage: string;
  reason: string;
  check?: true;
} & Modelled;
export type InboxGroup = {
  stage: string;
  label: string;
  n: number;
  items: InboxItem[];
  decided: DecidedImage[];
  failed: FailedImage[];
};

type Report = ReturnType<typeof steps>;
type ReportRun = Report["assets"][number]["runs"][number];
type ReportStep = ReportRun["steps"][number];

export const IMAGE_REVIEW = "image review";
const IMAGES_TO_REVIEW = "Images to review";

const isDecidedByAPerson = (step: ReportStep) => step.kind === "gate" && step.gate !== "checks";

const imagesOf = (run: ReportStep[], stage: string): PictureFile[] =>
  run
    .filter((step) => step.kind === "stage" && step.stage === stage)
    .flatMap((step) => step.outputs.filter(({ media }) => media === "image"));

const madeAt = (run: ReportStep[], stage: string): string | null => {
  const made = run.find((step) => step.kind === "stage" && step.stage === stage);
  return made?.ended_at ?? made?.run?.started_at ?? null;
};

const timeOf = ({ at }: InboxItem) => (at === null ? Number.NEGATIVE_INFINITY : Date.parse(at));

function lastRoundFirst<Item extends InboxItem>(items: Item[]): Item[] {
  const roundOf = ({ batch, round, stage }: Item) => JSON.stringify([batch, round, stage]);
  const lastMade = new Map<string, number>();
  for (const item of items)
    lastMade.set(roundOf(item), Math.max(timeOf(item), lastMade.get(roundOf(item)) ?? Number.NEGATIVE_INFINITY));
  const madeIn = (item: Item) => lastMade.get(roundOf(item)) ?? Number.NEGATIVE_INFINITY;
  return items.toSorted((a, b) => (madeIn(a) === madeIn(b) ? 0 : madeIn(b) - madeIn(a)));
}

const imageKey = (asset: string, stage: string) => `${asset}|${stage}`;
const newestFirst = (a: DecidedImage, b: DecidedImage) => Date.parse(b.at) - Date.parse(a.at);

function pictureOf(config: Config, paths: string[], design?: number): string | null {
  const images = picturesIn(config.store, paths);
  const picked = design && images.find((path) => path.endsWith(`/${designFile(design)}`));
  return picked || (images[0] ?? null);
}

function waitingStages({ assets }: Report): Set<string> {
  const gates = assets.flatMap(({ id, runs }) =>
    runs.flatMap((run) =>
      run.steps.filter((step) => waitsForAPerson(run, step)).map((gate) => imageKey(id, gate.stage)),
    ),
  );
  return new Set(gates);
}

const failedCheck = (step: ReportStep) => step.kind === "gate" && step.checks.some((check) => !check.passed);

const failedRows = (rows: Placed[]) =>
  rows.filter((row) => isFailed(rows, row) && (row.step.kind === "stage" || failedCheck(row.step)));

const imageOfReview = (config: Config, review: Review, type: ResultType, modelled: ModelledFrom): DecidedImage => ({
  asset: review.asset,
  type,
  round: review.round,
  stage: review.stage,
  picture: pictureOf(
    config,
    Object.keys(review.outputs).map((path) => `${review.asset}/${path}`),
    pickedBy(review),
  ),
  decision: review.decision,
  by: review.by,
  at: review.at,
  note: review.comment,
  ...modelled(Object.keys(review.outputs).map((path) => ({ path: `${review.asset}/${path}` }))),
});

const imageOfGate = (config: Config, { asset, run, step }: Placed, modelled: ModelledFrom): DecidedImage[] =>
  step.decisions.slice(-1).map(({ decision, by, at, comment }) => ({
    asset,
    type: typeOfStage(run.steps, step.stage),
    round: step.round ?? run.round,
    stage: step.stage,
    picture: pictureOf(
      config,
      imagesOf(run.steps, step.stage).map(({ path }) => path),
    ),
    decision,
    by,
    at,
    note: comment,
    ...modelled(outputsOf(run.steps, step.stage)),
  }));

function decidedImages(config: Config, report: Report, failed: Placed[], modelled: ModelledFrom): DecidedImage[] {
  const rows = rowsOf(report);
  const waiting = waitingStages(report);
  const failedStages = new Set(failed.map(({ asset, step }) => imageKey(asset, step.stage)));
  const queued = new Set(
    rows
      .filter(({ step }) => step.kind === "stage" && step.state === "queued")
      .map(({ asset, step }) => imageKey(asset, step.stage)),
  );
  const byStage = (reviews: Review[]) =>
    new Map(reviews.map((review) => [imageKey(review.asset, review.stage), review]));
  const recorded = readReviews(config.store);
  const reviewed = byStage(recorded);
  const byAPerson = byStage(recorded.filter((review) => !isAnAgentsChoice(review)));
  const decidedElsewhere = rows.filter(
    ({ asset, step }) => isDecidedByAPerson(step) && !reviewed.has(imageKey(asset, step.stage)),
  );
  const in3d = new Set(
    rows
      .filter(({ run, step }) => typeOfStage(run.steps, step.stage) === "3d")
      .map(({ asset, step }) => imageKey(asset, step.stage)),
  );
  const typeOf = ({ asset, stage }: Review) => (in3d.has(imageKey(asset, stage)) ? "3d" : "2d");
  return [
    ...[...byAPerson.values()].map((review) => imageOfReview(config, review, typeOf(review), modelled)),
    ...decidedElsewhere.flatMap((row) => imageOfGate(config, row, modelled)),
  ].flatMap((image) => {
    const key = imageKey(image.asset, image.stage);
    const isRedo = image.decision === "redo";
    if (waiting.has(key) || (isRedo && failedStages.has(key))) return [];
    return [isRedo && queued.has(key) ? { ...image, waitsForARun: true } : image];
  });
}

const noteOf = ({ comment, view_comments }: Decision) =>
  [comment, ...Object.entries(view_comments ?? {}).map(([view, said]) => `${view}: ${said}`)]
    .filter(Boolean)
    .join("; ");

const decidedInImageReview = (config: Config, { asset, round, views, last }: ReviewItem): DecidedImage[] =>
  last
    ? [
        {
          asset,
          type: "2d",
          round,
          stage: IMAGE_REVIEW,
          picture: pictureOf(
            config,
            Object.values(views).map(({ path }) => path),
          ),
          decision: last.decision === "approved" ? "approved" : "redo",
          by: null,
          at: last.at,
          note: noteOf(last),
        },
      ]
    : [];

function earlierInImageReview(config: Config, { round, history }: ReviewItem): DrawnFrom {
  const before = history.at(-1);
  if (!before || before.decision === "approved" || before.round === round) return {};
  const views = Object.values(viewsDecided(config, before));
  const pictures = picturesIn(
    config.store,
    views.map(({ path }) => path),
  );
  return { earlier: { round: before.round, note: noteOf(before), pictures } };
}

function drawnFromInRuns({ store }: Config) {
  const batches = new Map(readQueue(store).map(({ batch }) => [batch.name, batch]));
  const reviews = Map.groupBy(readReviews(store), ({ asset, stage }) => imageKey(asset, stage));
  return (asset: string, run: ReportRun, { stage, round = run.round }: ReportStep) =>
    drawnFrom({
      store,
      asset,
      round,
      stage,
      manifest: loadManifest(store, asset),
      reviews: reviews.get(imageKey(asset, stage)) ?? [],
      spec: batches.get(run.batch)?.assets.find(({ id }) => id === asset),
      inputs: run.steps.find((step) => step.kind === "stage" && step.stage === stage)?.inputs ?? [],
    });
}

type ModelledFrom = (outputs: { path: string }[]) => Modelled;

function modelledFrom(config: Config): ModelledFrom {
  const previewOf = previewsInStore(config, readQueue(config.store));
  return (outputs) => {
    const model = outputs.findLast(({ path }) => mediaOf(path) === "model")?.path;
    return model ? { model, preview: previewOf(model) } : {};
  };
}

const outputsOf = (run: ReportStep[], stage: string) =>
  run.filter((step) => step.kind === "stage" && step.stage === stage).flatMap(({ outputs }) => outputs);

const failedImage = ({ asset, run, step }: Placed, modelled: ModelledFrom): FailedImage => ({
  asset,
  type: typeOfStage(run.steps, step.stage),
  batch: run.batch,
  round: step.round ?? run.round,
  stage: step.stage,
  reason: step.error || step.detail,
  ...(step.kind === "gate" ? { check: true } : {}),
  ...modelled(outputsOf(run.steps, step.stage)),
});

function withItsPictures(
  { runs }: Report["assets"][number],
  { decidesToo }: ReportStep,
): Pick<InboxItem, "decidesToo"> {
  if (!decidesToo) return {};
  const made = runs.flatMap(({ steps: all }) => all).filter(({ kind }) => kind === "stage");
  const pictureOfStep = (step: DecidedToo) =>
    made
      .filter(({ round, stage }) => round !== undefined && isSameStep(step)({ round, stage }))
      .flatMap(({ outputs }) => outputs)
      .find(({ media }) => media === "image")?.path ?? null;
  return { decidesToo: decidesToo.map((step) => ({ ...step, picture: pictureOfStep(step) })) };
}

type Inbox = { total: number; replaced: ReplacedItem[]; groups: InboxGroup[]; labels: Record<string, string> };

export const inbox = (config: Config): Inbox => readingManifestsOnce(() => readInbox(config));

function readInbox(config: Config): Inbox {
  const groups = new Map<string, InboxGroup>();
  const report = steps(config);
  const recorded = recordedSteps(report.assets);
  const labels = new Map(recorded.map(({ name, label }) => [name, label]));
  const groupOf = (stage: string, label = labels.get(stage) ?? stage) => {
    const known = groups.get(stage);
    if (known) return known;
    const at = recorded.findIndex(({ name }) => name === stage);
    const group = { stage, label, n: (at < 0 ? recorded.length : at) + 1, items: [], decided: [], failed: [] };
    groups.set(stage, group);
    return group;
  };
  const decisions = new Set<string>();
  const modelled = modelledFrom(config);
  const forQa = new Set<string>();
  const drawnFromOf = report.runner ? drawnFromInRuns(config) : () => ({});
  const itemOf = (asset: Report["assets"][number], run: ReportRun, gate: ReportStep): InboxItem => ({
    asset: asset.id,
    kind: asset.kind,
    type: typeOfStage(run.steps, gate.stage),
    batch: run.batch,
    round: gate.round ?? run.round,
    stage: gate.stage,
    gate: gate.gate ?? "owner",
    at: madeAt(run.steps, gate.stage),
    ...widestOf(config, imagesOf(run.steps, gate.stage)),
    ...modelled(outputsOf(run.steps, gate.stage)),
    ...drawnFromOf(asset.id, run, gate),
    ...withItsPictures(asset, gate),
  });
  const missingIn = (asset: string, round: string, { notAsked, stage }: ReportStep): { missing?: string } => {
    const missing = notAsked?.why === "file missing" ? missingFileOf(config.store, asset, round, stage) : undefined;
    return missing ? { missing } : {};
  };
  const replaced = new Map<string, ReplacedItem>();
  for (const asset of report.assets)
    for (const run of asset.runs) {
      for (const step of run.steps)
        if (step.notAsked && isLeftOut(run, step))
          replaced.set(`${asset.id}|${step.round}|${step.stage}`, {
            ...itemOf(asset, run, step),
            version: step.notAsked.version,
            why: step.notAsked.why,
            ...missingIn(asset.id, step.round ?? run.round, step),
          });
      for (const gate of run.steps.filter((step) => waitsInReview(run, step))) {
        const isForQa = !waitsForAPerson(run, gate);
        const decision = `${asset.id}|${typeOfStage(run.steps, gate.stage)}`;
        const listed = isForQa ? forQa : decisions;
        if (listed.has(decision)) continue;
        listed.add(decision);
        groupOf(gate.stage).items.push(itemOf(asset, run, gate));
      }
    }
  const review = reviewState(config);
  for (const item of [...review.toReview, ...review.rigPose.filter((pose) => !pose.last)]) {
    if (decisions.has(`${item.asset}|2d`)) continue;
    decisions.add(`${item.asset}|2d`);
    groupOf(IMAGE_REVIEW, IMAGES_TO_REVIEW).items.push({
      asset: item.asset,
      kind: item.kind ?? "",
      type: "2d",
      batch: "",
      round: item.round,
      stage: IMAGE_REVIEW,
      gate: "owner",
      at: new Date(item.newest).toISOString(),
      ...widestOf(
        config,
        Object.values(item.views).map(({ path, sha }) => ({ path, sha256: sha })),
      ),
      ...earlierInImageReview(config, item),
    });
  }
  const rows = rowsOf(report);
  const failed = failedRows(rows).filter(asksAboutFailed(config.store, report));
  const makesAModel = makesAModelIn(report.assets);
  for (const row of failed) {
    const image = failedImage(row, modelled);
    const madeNothing = !outputsOf(row.run.steps, row.step.stage).length;
    groupOf(row.step.stage).failed.push(madeNothing && makesAModel(row.step.stage) ? { ...image, type: "3d" } : image);
  }
  const decided = decidedImages(config, report, failed, modelled);
  for (const image of decided) groupOf(image.stage).decided.push(image);
  const onlyChecked = new Set(
    rows.filter(({ step }) => step.gate === "checks").map(({ asset, step }) => imageKey(asset, step.stage)),
  );
  const decidedAtAGate = decided.filter(({ asset, stage }) => !onlyChecked.has(imageKey(asset, stage)));
  const listed = new Set([...decisions, ...decidedAtAGate.map(({ asset, type }) => `${asset}|${type}`)]);
  for (const item of [...review.approved, ...review.commented, ...review.rigPose]) {
    if (listed.has(`${item.asset}|2d`)) continue;
    const images = decidedInImageReview(config, item);
    if (images.length) groupOf(IMAGE_REVIEW, IMAGES_TO_REVIEW).decided.push(...images);
  }
  for (const group of groups.values()) {
    group.items = lastRoundFirst(group.items);
    group.decided.sort(newestFirst);
  }
  const sorted = [...groups.values()].sort((a, b) => a.n - b.n);
  return {
    total: decisions.size,
    replaced: lastRoundFirst([...replaced.values()]),
    groups: sorted,
    labels: Object.fromEntries([...labels, ...sorted.map((group) => [group.stage, group.label] as const)]),
  };
}
