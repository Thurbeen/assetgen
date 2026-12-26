import { isNotContinued } from "./review-asks.ts";
import { type AdapterLoopReport, adapterReport } from "./adapters.ts";
import type { ProjectConfig } from "./project/schema.ts";
import type { RentalInstance } from "./rentals-report.ts";
import { PREVIEW_STAGE, WAITS_FOR_A_RENTAL } from "./designs.ts";
import { seedsOf } from "./seeds.ts";
import { waitsForAPerson } from "./undecided.ts";
import { type AssetSteps, type Run, type Step, type StepsReport, stepsReport } from "./steps.ts";

export type WorkflowSpec = Required<Pick<NonNullable<ProjectConfig["workflow"]>, "lanes" | "gates">>;
export type LaneSpec = WorkflowSpec["lanes"][number];
export type UserGateSpec = WorkflowSpec["gates"][number];

export const DEFAULT_WORKFLOW: WorkflowSpec = {
  lanes: [
    { id: "previews", label: "Home previews", place: "home", stages: ["preview"] },
    { id: "batch-a", label: "Rented batch A", place: "rented", stages: ["concept", "views"] },
    { id: "cutout", label: "Home cutout", place: "home", stages: ["cutout"] },
    { id: "batch-b", label: "Rented batch B", place: "rented", stages: ["shape", "winner", "texture"] },
    { id: "cpu", label: "CPU: retopo, bake, rig", place: "cpu", stages: ["retopo", "bake", "rig", "game"] },
    {
      id: "adapters",
      label: "Adapter loop",
      place: "home",
      stages: ["train", "evaluate", "turn-dataset", "turn-lora"],
    },
  ],
  gates: [
    { id: "gate-1", label: "Gate 1: pick a design", stages: ["preview"] },
    { id: "gate-2", label: "Gate 2: concept and views", stages: ["concept", "views", "cutout"] },
  ],
};

export const workflowSpec = (configured: ProjectConfig["workflow"] = {}): WorkflowSpec => ({
  lanes: configured.lanes ?? DEFAULT_WORKFLOW.lanes,
  gates: configured.gates ?? DEFAULT_WORKFLOW.gates,
});

export type PositionStatus = "waits-on-user" | "waits-on-rental" | "failed" | "stopped" | "running" | "queued" | "done";

export type AssetPosition = {
  asset: string;
  kind: string;
  batch: string;
  round: string;
  lane: string | null;
  stage: string | null;
  status: PositionStatus;
  gate?: string;
  candidates?: number;
  detail: string;
};

export type LaneRental = Pick<RentalInstance, "name" | "id" | "batch" | "gpu_type" | "state" | "cost" | "forgotten">;

export type LaneReport = LaneSpec & {
  built: boolean;
  assets: string[];
  rounds: number;
  rentals: LaneRental[];
  cost: number;
  adapters: AdapterLoopReport[];
};

export type GateReport = UserGateSpec & { waiting: AssetPosition[] };

export type WorkflowReport = {
  runner: boolean;
  live: boolean;
  lanes: LaneReport[];
  gates: GateReport[];
  assets: AssetPosition[];
  rentals: { ceiling: number | null; spent: number; remaining: number | null; warning: boolean };
};

const CEILING_WARNING = 0.8;

export const ceilingWarning = (spent: number, ceiling: number | null) =>
  ceiling !== null && ceiling > 0 && spent > ceiling * CEILING_WARNING;

function candidatesOf(run: Run, stage: string): number {
  const images =
    run.steps
      .find((step) => step.kind === "stage" && step.stage === stage)
      ?.outputs.filter((f) => f.media === "image") ?? [];
  const seeds = seedsOf(images.map((image) => image.path));
  return seeds.size > 0 ? seeds.size : images.length;
}

function current(run: Run): { step: Step; status: PositionStatus } | undefined {
  const open = run.steps.filter((step) => step.state !== "done" && !step.notAsked);
  const failed = open.find((step) => step.state === "failed");
  if (failed) return { step: failed, status: "failed" };
  const stopped = open.find((step) => step.state === "stopped");
  if (stopped) return { step: stopped, status: "stopped" };
  const waiting = open.find((step) => waitsForAPerson(run, step));
  if (waiting) return { step: waiting, status: "waits-on-user" };
  const running = open.find((step) => step.state === "running");
  if (running) return { step: running, status: "running" };
  const notContinued = run.steps.find((step) => step.notAsked && isNotContinued(step.notAsked));
  if (notContinued) return { step: notContinued, status: "stopped" };
  const queued = open[0];
  return queued && { step: queued, status: "queued" };
}

function positionOf(asset: AssetSteps, run: Run, spec: WorkflowSpec): AssetPosition {
  const base = { asset: asset.id, kind: asset.kind, batch: run.batch, round: run.round };
  if (run.state === "refused")
    return { ...base, lane: null, stage: null, status: "failed", detail: run.refusal ?? "refused" };
  const now = current(run);
  if (!now) return { ...base, lane: null, stage: null, status: "done", detail: "every step done" };
  const { step, status } = now;
  const gate = status === "waits-on-user" ? spec.gates.find((g) => g.stages.includes(step.stage)) : undefined;
  return {
    ...base,
    lane: spec.lanes.find((lane) => lane.stages.includes(step.stage))?.id ?? null,
    stage: step.stage,
    status,
    ...(gate ? { gate: gate.id } : {}),
    ...(status === "waits-on-user" ? { candidates: candidatesOf(run, step.stage) } : {}),
    detail: step.detail,
  };
}

const laneRental = ({ name, id, batch, gpu_type, state, cost, forgotten }: RentalInstance): LaneRental => ({
  name,
  id,
  batch,
  gpu_type,
  state,
  cost,
  forgotten,
});

export const stageAfterPreviews = (spec: WorkflowSpec): string | undefined => {
  const stages = spec.lanes.flatMap((lane) => lane.stages);
  return stages.slice(stages.indexOf(PREVIEW_STAGE) + 1).find((stage) => stage !== PREVIEW_STAGE);
};

const pickedPreviewsOnly = (run: Run) =>
  run.steps.some((step) => step.kind === "gate" && step.stage === PREVIEW_STAGE) &&
  run.steps.every((step) => step.stage === PREVIEW_STAGE);

function waitingForARental(position: AssetPosition, run: Run, spec: WorkflowSpec): AssetPosition {
  if (position.status !== "done" || !pickedPreviewsOnly(run)) return position;
  const next = stageAfterPreviews(spec);
  const lane = spec.lanes.find((candidate) => next !== undefined && candidate.stages.includes(next))?.id ?? null;
  return { ...position, lane, stage: null, status: "waits-on-rental", detail: WAITS_FOR_A_RENTAL };
}

function assetPosition(asset: AssetSteps, spec: WorkflowSpec): AssetPosition | undefined {
  const positions = asset.runs.map((run) => positionOf(asset, run, spec));
  const last = asset.runs.at(-1);
  const latest = positions.at(-1);
  return (
    positions.find((position) => position.status === "waits-on-user") ??
    positions.find((position) => position.status === "running") ??
    (latest && last ? waitingForARental(latest, last, spec) : latest)
  );
}

export function positionsOf(report: StepsReport, spec: WorkflowSpec): AssetPosition[] {
  return report.assets.flatMap((asset) => {
    const position = assetPosition(asset, spec);
    return position ? [position] : [];
  });
}

export const workflowReport = (store: string, configured: ProjectConfig["workflow"] = {}, now = Date.now()) =>
  workflowOf(stepsReport(store, now), workflowSpec(configured), adapterReport(store));

export function workflowOf(
  report: StepsReport,
  spec: WorkflowSpec,
  adapters: AdapterLoopReport[] = [],
): WorkflowReport {
  const runs = report.assets.flatMap((asset) => asset.runs.map((run) => ({ asset, run })));
  const latest = positionsOf(report, spec);
  const lanes = spec.lanes.map((lane): LaneReport => {
    const mine = (stage: string) => lane.stages.includes(stage);
    const using = runs.filter(({ run }) => run.steps.some((step) => mine(step.stage)));
    const rentals = report.rentals.instances.filter((instance) => instance.stages.some(mine)).map(laneRental);
    return {
      ...lane,
      built: using.length > 0,
      assets: latest.filter((position) => position.lane === lane.id).map((position) => position.asset),
      rounds: new Set(using.map(({ run }) => `${run.batch}/${run.round}`)).size,
      rentals,
      cost: rentals.reduce((sum, rental) => sum + rental.cost, 0),
      adapters: adapters.filter((loop) => loop.stages.some(mine)),
    };
  });
  const gates = spec.gates.map((gate) => ({
    ...gate,
    waiting: latest.filter((position) => position.gate === gate.id),
  }));
  const { ceiling, spent, remaining } = report.rentals;
  return {
    runner: report.runner,
    live: report.live,
    lanes,
    gates,
    assets: latest,
    rentals: { ceiling, spent, remaining, warning: ceilingWarning(spent, ceiling) },
  };
}
