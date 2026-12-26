import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PipelineStage } from "../src/schema/pipeline.ts";

export const SEVEN_STAGES: PipelineStage[] = [
  { id: "sketches", label: "Quick sketches", kind: "run", steps: ["preview"], place: "local-gpu", tries: 3 },
  { id: "pick", label: "Pick a sketch", kind: "gate", steps: ["preview"], decides: "owner" },
  { id: "drawings", label: "Large drawings", kind: "run", steps: ["concept", "views"], place: "rented-gpu" },
  { id: "tidy", label: "Tidy up", kind: "run", steps: ["cutout"], place: "local-cpu", board: false },
  { id: "judge", label: "Judge the drawings", kind: "gate", steps: ["concept", "views", "cutout"], decides: "agent" },
  { id: "model", label: "Make the model", kind: "run", steps: ["shape"], place: "rented-gpu", account: "spare" },
  { id: "polish", label: "Polish the model", kind: "run", steps: ["retopo", "bake"], place: "any" },
];

export const savedPipelineFile = (store: string) => join(store, "_pipeline", "pipeline.json");

export function pipelineSavedByAnEarlierRelease(store: string, stages = SEVEN_STAGES): string {
  const document = { version: 1, versions: [{ n: 1, at: "2026-12-01T00:00:00Z", pipeline: { stages } }] };
  writeFileSync(savedPipelineFile(store), JSON.stringify(document, null, 1));
  return readFileSync(savedPipelineFile(store), "utf8");
}
