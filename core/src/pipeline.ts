import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "./contract.ts";
import type { ProjectConfig } from "./project/schema.ts";
import { writeJsonAtomic } from "./runner/files.ts";
import { carryOverSavedPipeline } from "./runner/queue.ts";
import { Pipeline, type PipelineStage, PipelineVersions } from "./schema/pipeline.ts";
import type { AssetSteps, StepsReport } from "./steps.ts";
import { latestRun, needsOf, STATE_ORDER, stepChip, stepReason } from "./workflow-graph.ts";
import { type AssetPosition, DEFAULT_WORKFLOW, positionsOf, type WorkflowSpec } from "./workflow.ts";

export { Pipeline, PipelineStage, PipelineVersions, STEP_KINDS, STORAGE_ROOTS } from "./schema/pipeline.ts";

/** The default template: seven stages, two of them gates. Training is its own panel, not a stage. */
export const DEFAULT_PIPELINE: Pipeline = {
  name: "3D model, rigged",
  stages: [
    {
      id: "previews",
      step_kind: "image-generator",
      label: "Previews",
      kind: "run",
      steps: ["preview"],
      place: "local-gpu",
      worker: "klein",
      input: "asset list",
      output: "drafts",
      tries: 3,
      keep: 3,
    },
    {
      id: "gate-1",
      step_kind: "review",
      label: "Gate 1: pick a design",
      kind: "gate",
      steps: ["preview"],
      decides: "owner",
      reviews: "the drafts: pick one design per asset",
      input: "drafts",
      output: "chosen design",
      on_fail: "back",
    },
    {
      id: "batch-a",
      step_kind: "image-generator",
      label: "Batch A: concept and views",
      kind: "run",
      steps: ["concept", "views"],
      place: "rented-gpu",
      worker: "klein",
      input: "chosen design",
      output: "views",
    },
    {
      id: "cutout",
      step_kind: "cutout",
      label: "Cutout",
      kind: "run",
      steps: ["cutout"],
      place: "local-gpu",
      worker: "cutout",
      input: "views",
      output: "clean views",
    },
    {
      id: "gate-2",
      step_kind: "review",
      label: "Gate 2: approve views",
      kind: "gate",
      steps: ["concept", "views", "cutout"],
      decides: "owner",
      reviews: "the clean views, before shapes are made",
      input: "clean views",
      output: "approved views",
      on_fail: "back",
    },
    {
      id: "batch-b",
      step_kind: "3d-generator",
      label: "Batch B: shape and texture",
      kind: "run",
      steps: ["shape", "winner", "texture"],
      place: "rented-gpu",
      worker: "shape",
      input: "approved views",
      output: "textured mesh",
    },
    {
      id: "finish",
      step_kind: "rig",
      label: "Finish: retopology, bake, rig",
      kind: "run",
      steps: ["retopo", "bake", "rig", "game"],
      place: "local-cpu",
      worker: "blender",
      input: "textured mesh",
      output: ".glb",
    },
  ],
};

const FIRST_INPUT = "asset list";

const PLACE_OF_LANE = { home: "local-gpu", rented: "rented-gpu", cpu: "local-cpu" } as const;
const LANE_OF_PLACE = { "local-gpu": "home", "rented-gpu": "rented", "local-cpu": "cpu", any: "home" } as const;

/** A project that configured `workflow` lanes or gates, and no pipeline, keeps its columns: each lane, then each gate after the last lane it guards. */
export function pipelineFromWorkflow(workflow: ProjectConfig["workflow"]): Pipeline | undefined {
  if (!workflow?.lanes && !workflow?.gates) return undefined;
  const lanes = workflow.lanes ?? DEFAULT_WORKFLOW.lanes;
  const gates = workflow.gates ?? DEFAULT_WORKFLOW.gates;
  const stages: PipelineStage[] = [];
  const placed = new Set<string>();
  const laneOf = (step: string) => lanes.findIndex((lane) => lane.stages.includes(step));
  lanes.forEach((lane, index) => {
    stages.push({
      id: lane.id,
      label: lane.label,
      kind: "run",
      steps: [...lane.stages],
      place: PLACE_OF_LANE[lane.place],
    });
    for (const gate of gates) {
      if (placed.has(gate.id)) continue;
      if (Math.max(...gate.stages.map(laneOf)) !== index) continue;
      stages.push({ id: gate.id, label: gate.label, kind: "gate", steps: [...gate.stages], decides: "owner" });
      placed.add(gate.id);
    }
  });
  for (const gate of gates.filter((g) => !placed.has(g.id)))
    stages.push({ id: gate.id, label: gate.label, kind: "gate", steps: [...gate.stages], decides: "owner" });
  return { stages };
}

/** The lanes and gates the workflow report reads, from a pipeline. */
export const workflowSpecOf = (pipeline: Pipeline): WorkflowSpec => ({
  lanes: pipeline.stages
    .filter((stage) => stage.kind !== "gate")
    .map((stage) => ({
      id: stage.id,
      label: stage.label,
      place: LANE_OF_PLACE[stage.place ?? "local-gpu"],
      stages: [...stage.steps],
    })),
  gates: pipeline.stages
    .filter((stage) => stage.kind === "gate")
    .map((stage) => ({ id: stage.id, label: stage.label, stages: [...stage.steps] })),
});

export type PipelineProblem = { stage?: string; level: "error" | "warning"; text: string };

const placeName = (place: PipelineStage["place"]) =>
  place === "rented-gpu" ? "rented" : place === "local-cpu" ? "the CPU" : place === "any" ? "any machine" : "set";

/** What stops a pipeline from being saved (errors), and what the editor flags on a stage (warnings). */
export function checkPipeline(pipeline: Pipeline): PipelineProblem[] {
  const problems: PipelineProblem[] = [];
  const error = (text: string, stage?: string) => problems.push({ level: "error", text, ...(stage ? { stage } : {}) });
  const warning = (text: string, stage?: string) =>
    problems.push({ level: "warning", text, ...(stage ? { stage } : {}) });
  const ids = new Set<string>();
  const owner = new Map<string, string>();
  const made = new Set<string>([FIRST_INPUT]);
  if (pipeline.stages.length === 0) error("the pipeline has no stage");
  pipeline.stages.forEach((stage, index) => {
    if (ids.has(stage.id)) error(`the id ${stage.id} is used twice`, stage.id);
    ids.add(stage.id);
    if (stage.steps.length === 0)
      error(stage.kind === "gate" ? "a gate guards no step" : "a stage runs no step", stage.id);
    if (new Set(stage.steps).size !== stage.steps.length) error("a step is listed twice", stage.id);
    if (stage.gpu && stage.place !== "local-gpu")
      error(`a GPU name needs the local GPU: ${stage.gpu} is not ${placeName(stage.place)}`, stage.id);
    if (stage.kind === "gate" && stage.step_kind && stage.step_kind !== "review")
      error("a gate is a review: its step kind is review", stage.id);
    if (stage.kind === "gate") {
      const before = new Set(pipeline.stages.slice(0, index).flatMap((s) => (s.kind === "gate" ? [] : s.steps)));
      const ahead = stage.steps.filter((step) => !before.has(step));
      if (ahead.length) error(`it guards ${ahead.join(", ")}, which no stage before it runs`, stage.id);
      if (stage.place || stage.gpu || stage.storage || stage.worker || stage.tries || stage.parallel)
        warning("a gate runs nothing: its machine, worker and tries are ignored", stage.id);
    } else {
      for (const step of stage.steps) {
        const first = owner.get(step);
        if (first) error(`the step ${step} is already run by ${first}`, stage.id);
        else owner.set(step, stage.id);
      }
      if (stage.decides) warning("only a gate has a decider", stage.id);
      if (stage.reviews) warning("only a gate reviews: what it reviews is ignored", stage.id);
    }
    if (stage.keep && stage.tries && stage.keep > stage.tries) error("it keeps more tries than it makes", stage.id);
    if (stage.input && !made.has(stage.input))
      warning(`it needs ${stage.input}, which no earlier stage makes`, stage.id);
    if (stage.output) made.add(stage.output);
  });
  for (const stage of pipeline.stages) {
    const target = stage.on_pass;
    if (target && target !== "next" && target !== "done" && !ids.has(target))
      error(`after it passes it goes to ${target}, which is not a stage`, stage.id);
    if (target === stage.id) error("after it passes it goes back to itself", stage.id);
  }
  return problems;
}

export const pipelineErrors = (pipeline: Pipeline) =>
  checkPipeline(pipeline).filter((problem) => problem.level === "error");

export const pipelineFile = (store: string) => join(store, "_pipeline", "pipeline.json");

export function readPipelineVersions(store: string): PipelineVersions {
  const path = pipelineFile(store);
  if (!existsSync(path)) return { version: 1, versions: [] };
  return parse(PipelineVersions, JSON.parse(readFileSync(path, "utf8")), path);
}

export type PipelineSource = "store" | "project" | "workflow" | "default";

/** The pipeline in use: the store's newest saved version, else the project config's `pipeline`, else one made from its `workflow`, else the default. */
export function pipelineOf(
  store: string,
  project?: Pick<ProjectConfig, "pipeline" | "workflow">,
): { pipeline: Pipeline; source: PipelineSource; version: number } {
  const saved = readPipelineVersions(store).versions.at(-1);
  if (saved) return { pipeline: saved.pipeline, source: "store", version: saved.n };
  if (project?.pipeline) return { pipeline: project.pipeline, source: "project", version: 0 };
  const fromWorkflow = pipelineFromWorkflow(project?.workflow);
  if (fromWorkflow) return { pipeline: fromWorkflow, source: "workflow", version: 0 };
  return { pipeline: DEFAULT_PIPELINE, source: "default", version: 0 };
}

export class PipelineRefused extends Error {}

export class PipelineChangedElsewhere extends PipelineRefused {
  readonly current: number;
  constructor(current: number, base: number) {
    super(`the pipeline changed elsewhere: version ${current} is the newest, this draft was built on version ${base}`);
    this.current = current;
  }
}

/**
 * Saves a new version; refuses one with errors. Assets keep what they have: only the board reads it.
 * With a base, refuses unless it is the newest version, so a save never replaces one it did not see.
 */
export function savePipeline(
  store: string,
  value: unknown,
  { at = new Date(), base }: { at?: Date; base?: number | undefined } = {},
): { version: number } {
  const pipeline = parse(Pipeline, value, "pipeline");
  const errors = pipelineErrors(pipeline);
  if (errors.length)
    throw new PipelineRefused(errors.map((e) => (e.stage ? `${e.stage}: ${e.text}` : e.text)).join("; "));
  const document = readPipelineVersions(store);
  const current = document.versions.at(-1)?.n ?? 0;
  if (base !== undefined && base !== current) throw new PipelineChangedElsewhere(current, base);
  carryOverSavedPipeline(store);
  const n = current + 1;
  document.versions.push({ n, at: at.toISOString(), pipeline });
  writeJsonAtomic(pipelineFile(store), document);
  return { version: n };
}

export type ColumnState = "queued" | "running" | "waiting-for-you" | "blocked" | "done" | "failed";
const COLUMN_STATES: ColumnState[] = ["queued", "running", "waiting-for-you", "blocked", "done", "failed"];

export type BoardColumn = Pick<PipelineStage, "id" | "label" | "kind" | "place"> & {
  counts: Record<ColumnState, number>;
};

export type StripStep = { step: string; state: ColumnState; reason?: string };

export type BoardRow = {
  asset: string;
  kind: string;
  batch: string;
  round: string;
  /** The column it sits in; null once every stage is done or when no column holds its step. */
  stage: string | null;
  state: ColumnState;
  detail: string;
  /** The steps of the asset's own runs, each after the steps it needs. */
  strip: StripStep[];
  /** The step the pipeline names after the asset's last one. */
  next?: string;
};

export type Board = { columns: BoardColumn[]; assets: BoardRow[]; counts: Record<ColumnState, number> };

const zero = (): Record<ColumnState, number> =>
  Object.fromEntries(COLUMN_STATES.map((state) => [state, 0])) as Record<ColumnState, number>;

const STATE_OF: Record<AssetPosition["status"], ColumnState> = {
  "waits-on-user": "waiting-for-you",
  "waits-on-rental": "blocked",
  failed: "failed",
  stopped: "blocked",
  running: "running",
  queued: "queued",
  done: "done",
};

function stepNamesInNeedsOrder({ runs }: AssetSteps): string[] {
  const needs = new Map<string, Set<string>>();
  for (const run of runs)
    for (const step of run.steps.filter(({ kind }) => kind === "stage"))
      needs.set(step.stage, new Set([...(needs.get(step.stage) ?? []), ...needsOf(run, step)]));
  const seen = new Set<string>();
  const ordered: string[] = [];
  const place = (name: string) => {
    const mine = needs.get(name);
    if (!mine || seen.has(name)) return;
    seen.add(name);
    mine.forEach(place);
    ordered.push(name);
  };
  [...needs.keys()].forEach(place);
  return ordered;
}

const NEEDS_A_REASON = new Set<ColumnState>(["blocked", "failed"]);

function stripStep(asset: AssetSteps, name: string): StripStep[] {
  const run = latestRun(asset, name);
  if (!run) return [];
  const steps = run.steps
    .filter(({ stage }) => stage === name)
    .map((step) => ({ state: stepChip(run, step), reason: step.error ?? stepReason(run, step) }));
  const first = STATE_ORDER.flatMap((state) => steps.find((step) => step.state === state) ?? [])[0];
  if (!first) return [];
  return [{ step: name, state: first.state, ...(NEEDS_A_REASON.has(first.state) ? { reason: first.reason } : {}) }];
}

function nextInRecipe(names: string[], { stages }: Pipeline): string | undefined {
  const recipe = stages.filter(({ kind }) => kind !== "gate").flatMap(({ steps }) => steps);
  const at = recipe.findIndex((step) => step === names.at(-1));
  const next = at < 0 ? undefined : recipe[at + 1];
  return next && !names.includes(next) ? next : undefined;
}

/** One count per asset, per column: the same numbers on every surface. */
export function boardOf(report: StepsReport, pipeline: Pipeline): Board {
  const shown = pipeline.stages.filter((stage) => stage.board !== false);
  const positions = positionsOf(report, workflowSpecOf(pipeline));
  const shownAtOrBefore = (id: string | null): number => {
    const at = pipeline.stages.findIndex((stage) => stage.id === id);
    const visible = (candidate: PipelineStage) => candidate.board !== false;
    const stage =
      pipeline.stages.slice(0, at + 1).findLast(visible) ??
      (at >= 0 ? pipeline.stages.slice(at).find(visible) : undefined);
    return stage ? shown.indexOf(stage) : -1;
  };
  const columnOf = (position: AssetPosition): number => {
    const gate = shown.findIndex((stage) => stage.id === position.gate);
    return gate >= 0 ? gate : shownAtOrBefore(position.lane);
  };
  const columns: BoardColumn[] = shown.map(({ id, label, kind, place }) => ({
    id,
    label,
    kind,
    ...(place ? { place } : {}),
    counts: zero(),
  }));
  const counts = zero();
  const stepsOf = new Map(report.assets.map((asset) => [asset.id, asset]));
  const assets = positions.map((position): BoardRow => {
    const state = STATE_OF[position.status];
    const at = state === "done" ? -1 : columnOf(position);
    counts[state] += 1;
    if (at >= 0) (columns[at] as BoardColumn).counts[state] += 1;
    const own = stepsOf.get(position.asset);
    const names = own ? stepNamesInNeedsOrder(own) : [];
    const next = nextInRecipe(names, pipeline);
    return {
      asset: position.asset,
      kind: position.kind,
      batch: position.batch,
      round: position.round,
      stage: at >= 0 ? (shown[at] as PipelineStage).id : null,
      state,
      detail: position.detail,
      strip: own ? names.flatMap((name) => stripStep(own, name)) : [],
      ...(next ? { next } : {}),
    };
  });
  return { columns, assets, counts };
}
