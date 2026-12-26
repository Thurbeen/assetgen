import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "../contract.ts";
import { type PipelineCarriedOver, type PipelineStage, PipelineVersions } from "../schema/pipeline.ts";
import { writeJsonAtomic } from "./files.ts";
import type { Batch, Placement, QueueEntry } from "./schema.ts";

type BatchStage = Batch["stages"][number];
type RunSettings = Pick<BatchStage, "placement" | "gpu" | "account" | "storage" | "parallel" | "timeout_min">;

const PLACEMENT_OF_PLACE: Record<NonNullable<PipelineStage["place"]>, Placement> = {
  "local-gpu": "local",
  "local-cpu": "cpu",
  "rented-gpu": "rented",
  any: "auto",
};

const pipelineFile = (store: string) => join(store, "_pipeline", "pipeline.json");

function readPipelineVersions(store: string): PipelineVersions {
  const path = pipelineFile(store);
  if (!existsSync(path)) return { version: 1, versions: [] };
  return parse(PipelineVersions, JSON.parse(readFileSync(path, "utf8")), path);
}

const carriedOverFile = (store: string) => join(store, "_pipeline", "pipeline-carried-over.json");

export const isCarriedOver = (store: string) => existsSync(carriedOverFile(store));

export const waitsForCarryOver = (store: string) => existsSync(pipelineFile(store)) && !isCarriedOver(store);

function runSettingsOf(stage: PipelineStage): RunSettings {
  return {
    ...(stage.place ? { placement: PLACEMENT_OF_PLACE[stage.place] } : {}),
    ...(stage.place === "local-gpu" && stage.gpu ? { gpu: stage.gpu } : {}),
    ...(stage.place === "rented-gpu" && stage.account && stage.account !== "any" ? { account: stage.account } : {}),
    ...(stage.storage ? { storage: stage.storage } : {}),
    ...(stage.parallel ? { parallel: stage.parallel } : {}),
    ...(stage.timeout_min ? { timeout_min: stage.timeout_min } : {}),
  };
}

export function withSavedSettings(store: string): (entry: QueueEntry) => QueueEntry {
  const saved = readPipelineVersions(store).versions.at(-1);
  const settingsOf = (step: string): RunSettings => {
    const covering = saved?.pipeline.stages.find(({ kind, steps }) => kind !== "gate" && steps.includes(step));
    return covering ? runSettingsOf(covering) : {};
  };
  const leavesOut = (stage: BatchStage) =>
    Object.keys(settingsOf(stage.stage)).some((setting) => stage[setting as keyof RunSettings] === undefined);
  return (entry) =>
    entry.state === "done" || !entry.batch.stages.some(leavesOut)
      ? entry
      : {
          ...entry,
          batch: {
            ...entry.batch,
            stages: entry.batch.stages.map((stage) => ({ ...settingsOf(stage.stage), ...stage })),
          },
        };
}

export const markCarriedOver = (store: string) =>
  writeJsonAtomic(carriedOverFile(store), {
    version: 1,
    at: new Date().toISOString(),
    pipeline_version: readPipelineVersions(store).versions.at(-1)?.n ?? 0,
  } satisfies PipelineCarriedOver);
