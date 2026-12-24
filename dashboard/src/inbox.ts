import { pipelineOf } from "../../core/src/pipeline.ts";
import type { Config } from "./config.ts";
import { type PictureFile, widestOf } from "./picture-size.ts";
import { reviewState } from "./review.ts";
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
export type InboxGroup = { stage: string; label: string; n: number; items: InboxItem[] };

type ReportStep = ReturnType<typeof steps>["assets"][number]["runs"][number]["steps"][number];

export const IMAGE_REVIEW = "image review";

const waitsOnAPerson = (run: ReportStep[], gate: ReportStep) =>
  gate.kind === "gate" &&
  gate.gate !== "checks" &&
  gate.decides !== "agent" &&
  (gate.chip === "waiting-for-you" || gate.chip === "queued") &&
  run.some((step) => step.kind === "stage" && step.stage === gate.stage && step.state === "done");

const imagesOf = (run: ReportStep[], stage: string): PictureFile[] =>
  run
    .filter((step) => step.kind === "stage" && step.stage === stage)
    .flatMap((step) => step.outputs.filter(({ media }) => media === "image"));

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
    const group = { stage, label: gate?.label ?? label, n: gate ? at + 1 : stages.length + 1, items: [] };
    groups.set(key, group);
    return group;
  };
  const waiting = new Set<string>();
  for (const asset of steps(config).assets)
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
    groupOf(IMAGE_REVIEW, "Images to review").items.push({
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
  const sorted = [...groups.values()].sort((a, b) => a.n - b.n);
  const labels = Object.fromEntries([
    ...stages.flatMap((s) => (s.kind === "gate" ? s.steps.map((step) => [step, s.label] as const) : [])),
    ...sorted.map((g) => [g.stage, g.label] as const),
  ]);
  return { total: waiting.size, groups: sorted, labels };
}
