import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Colour, encodeRgb, filled } from "../../core/src/image/pixels.ts";
import type { Batch } from "../../core/src/runner/schema.ts";
import { rentedWorker } from "../../core/test/rental/support.ts";
import { batch, fakeWorker, stage, tempDir } from "../../core/test/runner/support.ts";
import { answer, emptyProject, fileOf, type Side } from "./command-support.ts";

export type Change = { key: string; old?: unknown; new?: unknown };
export type PlannedStep = { step: string; label: string; does: string; reason?: string; changes: Change[] };
export type Planned = {
  asset: string;
  version: number;
  from_version: number;
  batch: string | null;
  steps: PlannedStep[];
};
export type Queued = { batch: string; title: string; state: string; next?: string; release?: string };
export type Regenerated = {
  comment: string;
  title: string;
  assets: Planned[];
  batches: Queued[];
  costs: { projected_cost: number; agent_cap: number; ceiling: number | null; problems: string[] }[];
  dry_run?: true;
};
export type StageRecord = { state: string; params: Record<string, unknown>; inputs: Record<string, string> };
export type Manifest = {
  rounds: Record<string, { version?: number; comment?: string; stages: Record<string, StageRecord> }>;
};
export type Pair = {
  step: string;
  same_record: boolean;
  same_settings: boolean | null;
  changed: { settings: { text: string }[] };
};
export type Compared = { a: { version: number }; b: { version: number; comment: string }; steps: Pair[] };
export type Batches = { batches: { name: string; state: string }[] };
export type Request = {
  id: string;
  state: string;
  assets: string[];
  comment: string;
  batches: string[];
  asked_by: string;
};

export const PROMPT = "a brass lantern";
export const PICTURE = { prompt: PROMPT, seed: 1, draws_from: ["prompt", "seed"] };
export const SHAPE = { resolution: 1536, seed: 4, draws_from: ["seed"] };

export const twoSteps = () => [
  stage("picture", { params: PICTURE }),
  stage("shape", { needs: ["picture"], params: SHAPE, placement: "cpu" }),
];

export function made(assets: string[] = ["lantern"], stages: Batch["stages"] = twoSteps(), at = emptyProject()): Side {
  answer(at, "batch", "add", fileOf("one.json", batch(at.world, "props-1", assets, stages)));
  answer(at, "batch", "run", "props-1");
  return at;
}

export const manifestOf = (at: Side, asset = "lantern") =>
  JSON.parse(readFileSync(join(at.world.store, asset, "manifest.json"), "utf8")) as Manifest;
export const roundsOf = (at: Side, version: number, asset = "lantern") =>
  Object.values(manifestOf(at, asset).rounds).filter((round) => round.version === version);
export const recordOf = (at: Side, version: number, step: string, asset = "lantern") => {
  const found = roundsOf(at, version, asset).find(({ stages }) => stages[step])?.stages[step];
  assert.ok(found, `Version ${version} of ${asset} has no ${step}`);
  return found;
};
export const doing = ({ steps }: Planned) => steps.map(({ step, does }) => [step, does]);
export const only = <Value>(values: Value[]): Value => {
  assert.equal(values.length, 1);
  return values[0] as Value;
};
export const queuedIn = (at: Side) => answer<Batches>(at, "batch", "list").batches;
export const regenerate = (at: Side, ...args: string[]) => answer<Regenerated>(at, "asset", "regenerate", ...args);
export const compared = (at: Side, asset = "lantern") => answer<Compared>(at, "asset", "compare", asset);

export const pictureFile = (name: string, colour: Colour) => {
  const file = join(tempDir("regenerate"), `${name}.png`);
  writeFileSync(file, encodeRgb(filled(16, 16, colour)));
  return file;
};

export function modelFile(name: string): string {
  const json = Buffer.from(JSON.stringify({ asset: { version: "2.0" }, meshes: [{ name, primitives: [] }] }));
  const chunk = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, " ")]);
  const header = Buffer.alloc(20);
  header.write("glTF", 0, "latin1");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(20 + chunk.length, 8);
  header.writeUInt32LE(chunk.length, 12);
  header.write("JSON", 16, "latin1");
  const file = join(tempDir("regenerate"), `${name}.glb`);
  writeFileSync(file, Buffer.concat([header, chunk]));
  return file;
}

export function placeOnARentedGpu(at: Side, asset = "lantern") {
  const worker = { ...rentedWorker({ max_cost: 5 }), tool: fakeWorker(at.world).tool };
  const path = join(at.world.store, "_pipeline", "queue", "props-1.json");
  const entry = JSON.parse(readFileSync(path, "utf8")) as { batch: Batch };
  entry.batch.workers = { gpu: worker };
  entry.batch.stages = entry.batch.stages.map((each) => ({ ...each, placement: "rented" }));
  writeFileSync(path, JSON.stringify(entry));
  const manifest = manifestOf(at, asset);
  const record = manifest.rounds.r1?.stages.shape as StageRecord & { run: Record<string, unknown> };
  record.run.where = { place: "rented", placement: "rented" };
  writeFileSync(join(at.world.store, asset, "manifest.json"), JSON.stringify(manifest));
}
