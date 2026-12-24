import { existsSync } from "node:fs";
import { fileIn } from "../../core/src/bulk.ts";
import { designFile, pickedBy } from "../../core/src/designs.ts";
import type { Review } from "../../core/src/documents.ts";
import { pipelineOf } from "../../core/src/pipeline.ts";
import { readReviews } from "../../core/src/runner/plan.ts";
import { mediaOf } from "../../core/src/steps.ts";
import type { Config } from "./config.ts";
import { type PictureFile, widestOf } from "./picture-size.ts";
import { type ReviewItem, reviewState } from "./review.ts";
import { isFailed, type Placed, rowsOf } from "./standing.ts";
import { steps } from "./steps.ts";

export type InboxItem = {
  asset: string;
  kind: string;
  batch: string;
  round: string;
  stage: string;
  gate: string;
  width: number | null;
  height: number | null;
};
export type DecidedImage = {
  asset: string;
  batch: string;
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
type ReportStep = Report["assets"][number]["runs"][number]["steps"][number];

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
  const images = paths.filter((path) => mediaOf(path) === "image" && existsSync(fileIn(config.store, path)));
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

function decidedImages(config: Config, report: Report, failed: Placed[]): { image: DecidedImage; label: string }[] {
  const rows = rowsOf(report);
  const waiting = waitingStages(report);
  const failedStages = new Set(failed.map(({ asset, step }) => imageKey(asset, step.stage)));
  const stageRows = new Map(
    rows.filter(({ step }) => step.kind === "stage").map((row) => [imageKey(row.asset, row.step.stage), row.step]),
  );
  const reviews = new Map(readReviews(config.store).map((review) => [imageKey(review.asset, review.stage), review]));
  return rows
    .filter(({ step }) => isDecidedByAPerson(step))
    .flatMap(({ asset, run, step }) => {
      const key = imageKey(asset, step.stage);
      const review = reviews.get(key);
      const last = review ?? step.decisions.at(-1);
      const redoFailed = last?.decision === "redo" && failedStages.has(key);
      if (!last || waiting.has(key) || redoFailed) return [];
      const paths = review
        ? Object.keys(review.outputs).map((path) => `${asset}/${path}`)
        : imagesOf(run.steps, step.stage).map(({ path }) => path);
      const waitsForARun = last.decision === "redo" && stageRows.get(key)?.state === "queued";
      const image: DecidedImage = {
        asset,
        batch: run.batch,
        round: review?.round ?? step.round ?? run.round,
        stage: step.stage,
        picture: pictureOf(config, paths, review && pickedBy(review)),
        decision: last.decision,
        by: last.by,
        at: last.at,
        note: last.comment,
        ...(waitsForARun ? { waitsForARun } : {}),
      };
      return [{ image, label: step.label }];
    });
}

const decidedInImageReview = (config: Config, { asset, round, views, last }: ReviewItem): DecidedImage[] =>
  last
    ? [
        {
          asset,
          batch: "",
          round,
          stage: IMAGE_REVIEW,
          picture: pictureOf(
            config,
            Object.values(views).map(({ path }) => path),
          ),
          decision: last.decision === "approved" ? "approved" : "redo",
          by: null,
          at: last.at,
          note: [last.comment, ...Object.entries(last.view_comments ?? {}).map(([view, said]) => `${view}: ${said}`)]
            .filter(Boolean)
            .join("; "),
        },
      ]
    : [];

const failedImage = ({ asset, run, step }: Placed): FailedImage => ({
  asset,
  batch: run.batch,
  round: step.round ?? run.round,
  stage: step.stage,
  reason: step.error || step.detail,
  ...(step.kind === "gate" ? { check: true } : {}),
});

export function inbox(config: Config): { total: number; groups: InboxGroup[]; labels: Record<string, string> } {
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
  const waiting = new Set<string>();
  for (const asset of report.assets)
    for (const run of asset.runs) {
      const gate = waiting.has(asset.id) ? undefined : run.steps.find((step) => waitsOnAPerson(run.steps, step));
      if (!gate) continue;
      waiting.add(asset.id);
      groupOf(gate.stage, gate.label).items.push({
        asset: asset.id,
        kind: asset.kind,
        batch: run.batch,
        round: gate.round ?? run.round,
        stage: gate.stage,
        gate: gate.gate ?? "owner",
        ...widestOf(config, imagesOf(run.steps, gate.stage)),
      });
    }
  const review = reviewState(config);
  for (const item of [...review.toReview, ...review.rigPose.filter((pose) => !pose.last)]) {
    if (waiting.has(item.asset)) continue;
    waiting.add(item.asset);
    groupOf(IMAGE_REVIEW, IMAGES_TO_REVIEW).items.push({
      asset: item.asset,
      kind: item.kind ?? "",
      batch: "",
      round: item.round,
      stage: IMAGE_REVIEW,
      gate: "owner",
      ...widestOf(
        config,
        Object.values(item.views).map(({ path, sha }) => ({ path, sha256: sha })),
      ),
    });
  }
  const failed = failedRows(rowsOf(report));
  for (const row of failed) {
    const { stage } = row.step;
    const own = row.run.steps.find((step) => step.stage === stage && isDecidedByAPerson(step));
    const covering = stages[gateAt(stage)];
    if (own || (covering && covering.decides !== "agent"))
      groupOf(stage, own?.label ?? stage).failed.push(failedImage(row));
  }
  const decided = decidedImages(config, report, failed);
  for (const { image, label } of decided) groupOf(image.stage, label).decided.push(image);
  const listed = new Set([...waiting, ...decided.map(({ image }) => image.asset)]);
  for (const item of [...review.approved, ...review.commented, ...review.rigPose]) {
    if (listed.has(item.asset)) continue;
    const images = decidedInImageReview(config, item);
    if (images.length) groupOf(IMAGE_REVIEW, IMAGES_TO_REVIEW).decided.push(...images);
  }
  for (const group of groups.values()) group.decided.sort(newestFirst);
  const sorted = [...groups.values()].sort((a, b) => a.n - b.n);
  const labels = Object.fromEntries([
    ...stages.flatMap((s) => (s.kind === "gate" ? s.steps.map((step) => [step, s.label] as const) : [])),
    ...sorted.map((g) => [g.stage, g.label] as const),
  ]);
  return { total: waiting.size, groups: sorted, labels };
}
