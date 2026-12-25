import { designFile, pickedBy } from "../../core/src/designs.ts";
import type { Review } from "../../core/src/documents.ts";
import { pipelineOf } from "../../core/src/pipeline.ts";
import { type ResultType, typeOfStage } from "../../core/src/result-type.ts";
import { loadManifest, readReviews } from "../../core/src/runner/plan.ts";
import { readQueue } from "../../core/src/runner/queue.ts";
import { readingManifestsOnce } from "../../core/src/store.ts";
import type { Config } from "./config.ts";
import { type DrawnFrom, drawnFrom, picturesIn } from "./drawn-from.ts";
import { type PictureFile, widestOf } from "./picture-size.ts";
import { type Decision, newestPicture, type ReviewItem, reviewState, viewsDecided } from "./review.ts";
import { isFailed, type Placed, rowsOf } from "./standing.ts";
import { steps } from "./steps.ts";

export type InboxItem = {
  asset: string;
  kind: string;
  type: ResultType;
  batch: string;
  round: string;
  stage: string;
  gate: string;
  width: number | null;
  height: number | null;
} & DrawnFrom;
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
};
export type FailedImage = {
  asset: string;
  type: ResultType;
  batch: string;
  round: string;
  stage: string;
  reason: string;
  check?: true;
};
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

const isDecidedByAPerson = (step: ReportStep) =>
  step.kind === "gate" && step.gate !== "checks" && step.decides !== "agent";

const waitsOnAPerson = (run: ReportStep[], gate: ReportStep) =>
  isDecidedByAPerson(gate) &&
  (gate.chip === "waiting-for-you" || gate.chip === "queued") &&
  run.some((step) => step.kind === "stage" && step.stage === gate.stage && step.state === "done");

const imagesOf = (run: ReportStep[], stage: string): PictureFile[] =>
  run
    .filter((step) => step.kind === "stage" && step.stage === stage)
    .flatMap((step) => step.outputs.filter(({ media }) => media === "image"));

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
      run.steps.filter((step) => waitsOnAPerson(run.steps, step)).map((gate) => imageKey(id, gate.stage)),
    ),
  );
  return new Set(gates);
}

const failedCheck = (step: ReportStep) => step.kind === "gate" && step.checks.some((check) => !check.passed);

const failedRows = (rows: Placed[]) =>
  rows.filter((row) => isFailed(rows, row) && (row.step.kind === "stage" || failedCheck(row.step)));

const imageOfReview = (config: Config, review: Review, type: ResultType): DecidedImage => ({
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
});

const imageOfGate = (config: Config, { asset, run, step }: Placed): DecidedImage[] =>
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
  }));

function decidedImages(config: Config, report: Report, failed: Placed[]): DecidedImage[] {
  const rows = rowsOf(report);
  const waiting = waitingStages(report);
  const failedStages = new Set(failed.map(({ asset, step }) => imageKey(asset, step.stage)));
  const queued = new Set(
    rows
      .filter(({ step }) => step.kind === "stage" && step.state === "queued")
      .map(({ asset, step }) => imageKey(asset, step.stage)),
  );
  const reviews = new Map(readReviews(config.store).map((review) => [imageKey(review.asset, review.stage), review]));
  const decidedElsewhere = rows.filter(
    ({ asset, step }) => isDecidedByAPerson(step) && !reviews.has(imageKey(asset, step.stage)),
  );
  const in3d = new Set(
    rows
      .filter(({ run, step }) => typeOfStage(run.steps, step.stage) === "3d")
      .map(({ asset, step }) => imageKey(asset, step.stage)),
  );
  const typeOf = ({ asset, stage }: Review) => (in3d.has(imageKey(asset, stage)) ? "3d" : "2d");
  return [
    ...[...reviews.values()].map((review) => imageOfReview(config, review, typeOf(review))),
    ...decidedElsewhere.flatMap((row) => imageOfGate(config, row)),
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

const failedImage = ({ asset, run, step }: Placed): FailedImage => ({
  asset,
  type: typeOfStage(run.steps, step.stage),
  batch: run.batch,
  round: step.round ?? run.round,
  stage: step.stage,
  reason: step.error || step.detail,
  ...(step.kind === "gate" ? { check: true } : {}),
});

type Inbox = { total: number; groups: InboxGroup[]; labels: Record<string, string> };
export type NextDecision = Pick<InboxItem, "asset" | "round"> & { label: string; pictures: string[] };

export const inbox = (config: Config): Inbox => readingManifestsOnce(() => readInbox(config).queue);

export const waitingNow = (config: Config): { total: number; decision: NextDecision | null } =>
  readingManifestsOnce(() => {
    const { queue, imagesOfItem } = readInbox(config);
    const group = queue.groups.find(({ items }) => items.length);
    const item = group?.items[0];
    if (!group || !item) return { total: queue.total, decision: null };
    const { asset, round } = item;
    const drawn = picturesIn(config.store, imagesOfItem.get(item) ?? []);
    const newest = drawn.length ? undefined : newestPicture(config, asset);
    return {
      total: queue.total,
      decision: { asset, round, label: group.label, pictures: newest ? [newest] : drawn },
    };
  });

function readInbox(config: Config): { queue: Inbox; imagesOfItem: Map<InboxItem, string[]> } {
  const imagesOfItem = new Map<InboxItem, string[]>();
  const addItem = (group: InboxGroup, images: PictureFile[], item: Omit<InboxItem, "width" | "height">) => {
    const sized = { ...item, ...widestOf(config, images) };
    group.items.push(sized);
    imagesOfItem.set(
      sized,
      images.map(({ path }) => path),
    );
  };
  const groups = new Map<string, InboxGroup>();
  const stages = pipelineOf(config.store, config.project).pipeline.stages;
  const gateAt = (stage: string) => stages.findIndex((s) => s.kind === "gate" && s.steps.includes(stage));
  const groupOf = (stage: string, label: string) => {
    const at = gateAt(stage);
    const gate = stages[at];
    const key = gate ? gate.id : stage;
    const known = groups.get(key);
    if (known) return known;
    const group = {
      stage,
      label: gate?.label ?? label,
      n: gate ? at + 1 : stages.length + 1,
      items: [],
      decided: [],
      failed: [],
    };
    groups.set(key, group);
    return group;
  };
  const report = steps(config);
  const decisions = new Set<string>();
  const drawnFromOf = report.runner ? drawnFromInRuns(config) : () => ({});
  for (const asset of report.assets)
    for (const run of asset.runs) {
      const gate = run.steps.find((step) => waitsOnAPerson(run.steps, step));
      if (!gate) continue;
      const type = typeOfStage(run.steps, gate.stage);
      const decision = `${asset.id}|${type}`;
      if (decisions.has(decision)) continue;
      decisions.add(decision);
      addItem(groupOf(gate.stage, gate.label), imagesOf(run.steps, gate.stage), {
        asset: asset.id,
        kind: asset.kind,
        type,
        batch: run.batch,
        round: gate.round ?? run.round,
        stage: gate.stage,
        gate: gate.gate ?? "owner",
        ...drawnFromOf(asset.id, run, gate),
      });
    }
  const review = reviewState(config);
  for (const item of [...review.toReview, ...review.rigPose.filter((pose) => !pose.last)]) {
    if (decisions.has(`${item.asset}|2d`)) continue;
    decisions.add(`${item.asset}|2d`);
    const images = Object.values(item.views).map(({ path, sha }) => ({ path, sha256: sha }));
    addItem(groupOf(IMAGE_REVIEW, IMAGES_TO_REVIEW), images, {
      asset: item.asset,
      kind: item.kind ?? "",
      type: "2d",
      batch: "",
      round: item.round,
      stage: IMAGE_REVIEW,
      gate: "owner",
      ...earlierInImageReview(config, item),
    });
  }
  const rows = rowsOf(report);
  const failed = failedRows(rows);
  const gateLabels = new Map(
    rows.filter(({ step }) => isDecidedByAPerson(step)).map(({ step }) => [step.stage, step.label]),
  );
  const reported = new Set(rows.map(({ step }) => step.stage));
  const isForAPerson = (stage: string) => {
    const covering = stages[gateAt(stage)];
    return covering ? covering.decides !== "agent" : gateLabels.has(stage) || !reported.has(stage);
  };
  for (const row of failed) {
    const { stage } = row.step;
    if (isForAPerson(stage)) groupOf(stage, gateLabels.get(stage) ?? stage).failed.push(failedImage(row));
  }
  const decided = decidedImages(config, report, failed).filter(({ stage }) => isForAPerson(stage));
  for (const image of decided) groupOf(image.stage, gateLabels.get(image.stage) ?? image.stage).decided.push(image);
  const listed = new Set([...decisions, ...decided.map(({ asset, type }) => `${asset}|${type}`)]);
  for (const item of [...review.approved, ...review.commented, ...review.rigPose]) {
    if (listed.has(`${item.asset}|2d`)) continue;
    const images = decidedInImageReview(config, item);
    if (images.length) groupOf(IMAGE_REVIEW, IMAGES_TO_REVIEW).decided.push(...images);
  }
  for (const group of groups.values()) group.decided.sort(newestFirst);
  const sorted = [...groups.values()].sort((a, b) => a.n - b.n);
  const labels = Object.fromEntries([
    ...stages.flatMap((s) => (s.kind === "gate" ? s.steps.map((step) => [step, s.label] as const) : [])),
    ...sorted.map((g) => [g.stage, g.label] as const),
  ]);
  return { queue: { total: decisions.size, groups: sorted, labels }, imagesOfItem };
}
