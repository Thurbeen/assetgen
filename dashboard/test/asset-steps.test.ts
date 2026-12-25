import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type AssetVersions,
  chosenVersion,
  factLines,
  pairToCompare,
  type StepFacts,
  stationsOf,
  type VersionHeading,
  whatMadeIt,
} from "../web/asset-steps.ts";

const GPU = { gpu: "NVIDIA A40", gpu_count: 1, gpu_memory_mib: 49_152 };
const RENTED: StepFacts["where"] = { place: "rented", machine: "box-1", provider: "runpod", cpu: false, ...GPU };

const shape = (more: Partial<StepFacts> = {}): StepFacts => ({
  step: "shape",
  label: "Shape",
  state: "checked",
  kept: null,
  round: "r1",
  comment: null,
  files: [{ name: "model.glb", path: "lantern/shape/r1/model.glb", sha256: "a", media: "model", place: "synced" }],
  tool: { name: "dense", version: "1.2.0" },
  model: { name: "TRELLIS.2", repository: "Comfy-Org/TRELLIS.2", revision: "430a9d09b2416687", licence: "MIT" },
  settings: { resolution: 1536 },
  seed: 1,
  where: RENTED,
  metrics: { peak_gpu_memory_mib: 27_955 },
  seconds: 465,
  cost: 0.0762,
  started_at: "2026-12-14T10:12:00Z",
  started_by: { kind: "agent", name: "props session" },
  batch: { name: "b1", title: "Props" },
  made_outside: null,
  error: null,
  ...more,
});

const heading = (version: number, started_from: number | null = null): VersionHeading => ({
  version,
  title: `Version ${version}`,
  at: "2026-12-14T10:12:00Z",
  comment: null,
  started_from,
  totals: { steps: 1, seconds: 1, cost: 0, without_seconds: 0, without_cost: 0 },
});

const plain = (html: string) => html.replaceAll(/<[^>]+>/g, "");

test("a rented step names its model, its card with the memory, its time and its cost", () => {
  assert.deepEqual(factLines(shape()), ["TRELLIS.2 · 430a9d0", "Rented · NVIDIA A40 48 GB", "7 min 45 s · $0.08"]);
});

test("a fact that is missing is named as not recorded, one by one", () => {
  const where = { ...RENTED, gpu: null, gpu_memory_mib: null };
  const lines = factLines(shape({ where, cost: null, model: { ...shape().model, revision: null } })).map(plain);
  assert.deepEqual(lines, [
    "TRELLIS.2 · revision: not recorded",
    "Rented · GPU: not recorded",
    "7 min 45 s · cost: not recorded",
  ]);
});

test("what made it holds the machine, the memory used and what the cost counts", () => {
  const made = plain(whatMadeIt(shape(), { price_per_hour: 0.59, basis: "its time on the rented machine" }));
  assert.match(made, /Rented · NVIDIA A40 48 GB · box-1 · runpod · used 27\.3 GB/);
  assert.match(made, /\$0\.08: its time on the rented machine, at \$0\.59 an hour/);
  assert.match(made, /by agent props session · Props/);
});

test("the address opens the version it names, else the newest that holds its model or its step, else the newest", () => {
  const later = shape({ step: "picture", round: "r2", files: [] });
  const found: AssetVersions = {
    asset: "lantern",
    versions: [heading(1), heading(2, 1)],
    steps: new Map([
      [1, [shape()]],
      [2, [later]],
    ]),
  };
  const opened = (asked: { version?: string; model?: string; stage?: string }) =>
    chosenVersion(found, { version: null, model: null, stage: null, ...asked })?.version;
  assert.equal(opened({}), 2);
  assert.equal(opened({ version: "1" }), 1);
  assert.equal(opened({ version: "7" }), 2);
  assert.equal(opened({ model: "lantern/shape/r1/model.glb" }), 1);
  assert.equal(opened({ stage: "shape" }), 1);
  assert.equal(opened({ stage: "unknown" }), 2);
});

test("steps that wait to run follow the recorded ones on the newest version only", () => {
  const found: AssetVersions = {
    asset: "lantern",
    versions: [heading(1), heading(2, 1)],
    steps: new Map([
      [1, [shape()]],
      [2, [shape({ round: "r2" })]],
    ]),
  };
  const strip = [
    { step: "shape", state: "running" as const },
    { step: "bake", state: "queued" as const },
  ];
  const shown = (version: number) => stationsOf(found, version, strip, "rig").map(({ label, chip }) => [label, chip]);
  assert.deepEqual(shown(1), [["Shape", "done"]]);
  assert.deepEqual(shown(2), [
    ["Shape", "running"],
    ["Bake", "queued"],
    ["Rig", undefined],
  ]);
});

test("a version is compared with the one it started from, and the first with the next", () => {
  const versions = [heading(1), heading(2, 1), heading(3, 1)];
  assert.equal(pairToCompare(versions, versions[2]), "1-3");
  assert.equal(pairToCompare(versions, versions[0]), "1-2");
  assert.equal(pairToCompare([heading(1)], heading(1)), undefined);
});
