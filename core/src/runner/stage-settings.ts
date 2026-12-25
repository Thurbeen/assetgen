import { bulkRootOf } from "../bulk.ts";
import { readPipelineVersions } from "../pipeline.ts";
import type { Pipeline, PipelineStage } from "../schema/pipeline.ts";
import { readQueue } from "./queue.ts";
import type { Batch, Placement, QueueEntry, StorageRoot } from "./schema.ts";

type BatchStage = Batch["stages"][number];

export type Executor = { place: Placement; gpu?: string };

const PLACEMENT_OF_PLACE: Record<NonNullable<PipelineStage["place"]>, Placement> = {
  "local-gpu": "local",
  "local-cpu": "cpu",
  "rented-gpu": "rented",
  any: "auto",
};

const RUN_SETTINGS = ["placement", "gpu", "account", "storage", "parallel", "timeout_min"] as const;

export const savedPipeline = (store: string): Pipeline | undefined =>
  readPipelineVersions(store).versions.at(-1)?.pipeline;

const coveringStage = (pipeline: Pipeline, step: string): PipelineStage | undefined =>
  pipeline.stages.find((stage) => stage.kind !== "gate" && stage.steps.includes(step));

export function placementIn(pipeline: Pipeline | undefined, step: string): Placement {
  const place = pipeline && coveringStage(pipeline, step)?.place;
  return place ? PLACEMENT_OF_PLACE[place] : "local";
}

function runSettingsOf(stage: PipelineStage): Partial<Pick<BatchStage, (typeof RUN_SETTINGS)[number]>> {
  return {
    ...(stage.place ? { placement: PLACEMENT_OF_PLACE[stage.place] } : {}),
    ...(stage.place === "local-gpu" && stage.gpu ? { gpu: stage.gpu } : {}),
    ...(stage.place === "rented-gpu" && stage.account && stage.account !== "any" ? { account: stage.account } : {}),
    ...(stage.storage ? { storage: stage.storage } : {}),
    ...(stage.parallel ? { parallel: stage.parallel } : {}),
    ...(stage.timeout_min ? { timeout_min: stage.timeout_min } : {}),
  };
}

function resolveStage(
  batch: string,
  definition: BatchStage,
  pipeline: Pipeline | undefined,
  warn: (message: string) => void,
): BatchStage {
  const covering = pipeline && coveringStage(pipeline, definition.stage);
  if (!covering) return { ...definition, placement: definition.placement ?? "local" };
  const keepsItsOwn = (setting: string, own: unknown, wanted: unknown) =>
    warn(
      `batch ${batch}: stage ${definition.stage} keeps its own ${setting} ${String(own)}; the pipeline stage ${covering.id} says ${String(wanted)}`,
    );
  const resolved: BatchStage = { ...definition };
  const wanted = runSettingsOf(covering);
  for (const setting of RUN_SETTINGS) {
    const value = wanted[setting];
    if (value === undefined) continue;
    if (definition[setting] === undefined) Object.assign(resolved, { [setting]: value });
    else if (definition[setting] !== value) keepsItsOwn(setting, definition[setting], value);
  }
  resolved.placement ??= "local";
  return resolved;
}

export function batchAsRun(
  batch: Batch,
  pipeline: Pipeline | undefined,
  warn: (message: string) => void = () => {},
): Batch {
  return { ...batch, stages: batch.stages.map((definition) => resolveStage(batch.name, definition, pipeline, warn)) };
}

export function queueAsRun(
  store: string,
  warn: (message: string) => void = () => {},
  notQueuedYet: QueueEntry[] = [],
): QueueEntry[] {
  const pipeline = savedPipeline(store);
  return [...readQueue(store), ...notQueuedYet].map((entry) => ({
    ...entry,
    batch: batchAsRun(entry.batch, pipeline, warn),
  }));
}

export const executorOf = (definition: BatchStage): Executor => ({
  place: definition.placement ?? "local",
  ...(definition.placement === "local" && definition.gpu ? { gpu: definition.gpu } : {}),
});

export function writesTo(store: string, storage: StorageRoot | undefined): string {
  if (storage === "store") return store;
  return bulkRootOf(store) ?? store;
}

export const storageProblems = (store: string, batch: Batch): string[] =>
  bulkRootOf(store) !== undefined
    ? []
    : batch.stages
        .filter((definition) => definition.storage === "bulk")
        .map(
          (definition) =>
            `stage ${definition.stage} writes to the bulk folder, and no bulk folder is set for this store`,
        );
