import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { encodeRgb, filled } from "../src/image/pixels.ts";
import type { Batch } from "../src/runner/schema.ts";
import { makeWorld, readManifestJson, tempDir, type World } from "../test/runner/support.ts";
import { queue, run } from "./support.ts";

const WORKER_DIR = join(import.meta.dirname, "..", "..", "workers", "klein");
const PYTHON = process.env.THURCAST_KLEIN_PYTHON ?? join(WORKER_DIR, ".venv", "bin", "python");
const SIDES = ["back", "left", "right"] as const;

function picture(width: number, height: number, box: [number, number, number, number]): Uint8Array {
  const image = filled(width, height, [230, 230, 230]);
  const [left, top, right, bottom] = box;
  for (let y = top; y < bottom; y++)
    for (let x = left; x < right; x++) image.data.set([40, 40, 40], (y * width + x) * 3);
  return encodeRgb(image);
}

const FRONT: [number, number, number, number] = [20, 10, 44, 54];
const TURNED: Record<(typeof SIDES)[number], [number, number, number, number]> = {
  back: [20, 10, 44, 54],
  left: [12, 10, 36, 54],
  right: [28, 10, 52, 54],
};

type SourceAsset = { id: string; kind: string; round: string; decision: string; views?: string[] };

function sourceStore(assets: SourceAsset[]): { store: string; approvals: string; profile: object } {
  const store = tempDir("turn-source");
  for (const asset of assets) {
    mkdirSync(join(store, asset.id, "concept", asset.round), { recursive: true });
    mkdirSync(join(store, asset.id, "views", asset.round), { recursive: true });
    writeFileSync(join(store, asset.id, "manifest.json"), JSON.stringify({ kind: asset.kind }));
    writeFileSync(join(store, asset.id, "concept", asset.round, "concept.png"), picture(64, 64, FRONT));
    for (const side of SIDES)
      writeFileSync(join(store, asset.id, "views", asset.round, `concept_${side}.png`), picture(64, 64, TURNED[side]));
  }
  const approvals = join(store, "approvals.json");
  writeFileSync(
    approvals,
    JSON.stringify({
      version: 1,
      entries: assets.map((asset) => ({
        asset: asset.id,
        round: asset.round,
        views: asset.views ?? ["front", ...SIDES],
        decision: asset.decision,
      })),
    }),
  );
  const profile = {
    sides: {
      back: "Turn it around to its back.",
      left: "Turn it so its nose points left.",
      right: "Turn it so its nose points right.",
    },
    poses: { hero: "standing in a neutral A pose, arms clear of the body, legs apart, hands open." },
    pose_of: { golem: "" },
    pose_breaks: { knight: ["left"] },
  };
  return { store, approvals, profile };
}

const turnsWorker = {
  transport: { kind: "subprocess" as const, argv: [PYTHON, join(WORKER_DIR, "turns.py")] },
  tool: { name: "thurcast-turns", version: "1.0.0" },
  image: null,
  variants: { default: { min_vram_mib: 0 } },
};

function syntheticRenders(): unknown[] {
  const folder = tempDir("turn-renders");
  const files: Record<string, { path: string; sha256: string }> = {};
  for (const [side, box] of [["front", FRONT], ...Object.entries(TURNED)] as const) {
    const path = join(folder, `${side}.png`);
    const bytes = picture(64, 64, box);
    writeFileSync(path, bytes);
    files[side] = { path, sha256: createHash("sha256").update(bytes).digest("hex") };
  }
  return [{ id: "toy-robot", kind: "hero", prompt: "a toy robot", files }];
}

function turnBatch(
  source: ReturnType<typeof sourceStore>,
  evaluate: unknown[] = ["barrel"],
  synthetic: unknown[] = [],
): Batch {
  return {
    version: 2,
    name: "turn-1",
    project: "Fixture",
    round: "r1",
    workers: { turns: turnsWorker },
    stages: [
      {
        stage: "turn-dataset",
        worker: "turns",
        needs: [],
        params: {
          store: source.store,
          approvals: source.approvals,
          profile: source.profile,
          held_out: ["crate"],
          synthetic,
          evaluate,
        },
        gate: "checks",
        placement: "local",
      },
      {
        stage: "turn-lora",
        worker: "turns",
        needs: ["turn-dataset"],
        params: { model: "stand-in", steps: 30, checkpoint_every: 10, seed: 5 },
        gate: "owner",
        placement: "local",
      },
    ],
    assets: [{ id: "turn-lora", kind: "adapter", params: {} }],
  };
}

type Record_ = { state: string; outputs: Record<string, string>; metrics: Record<string, unknown> };
function isolate(prefix = "THURCAST"): (lines: string, fromCall?: number) => void {
  delete process.env.THURCAST_TURNS_STATE;
  delete process.env.THURCAST_NVIDIA_SMI;
  process.env[`${prefix}_TURNS_STATE`] = tempDir("turn-state");
  const folder = tempDir("turn-smi");
  const smi = join(folder, "nvidia-smi");
  process.env[`${prefix}_NVIDIA_SMI`] = smi;
  const gpuUsers = (lines: string, fromCall = 1) => {
    writeFileSync(join(folder, "calls"), "");
    writeFileSync(
      smi,
      `#!/bin/sh\necho >> ${join(folder, "calls")}\n[ $(wc -l < ${join(folder, "calls")}) -ge ${fromCall} ] && printf '${lines}'\nexit 0\n`,
      { mode: 0o755 },
    );
  };
  gpuUsers("");
  return gpuUsers;
}

const recordOf = (world: World, stage: string) =>
  readManifestJson(world, "turn-lora").rounds.r1?.stages[stage] as unknown as Record_;

test("a turn dataset from approved assets, then a turn adapter trained on it and judged against the baseline", async () => {
  const source = sourceStore([
    { id: "knight", kind: "hero", round: "r2", decision: "approved" },
    { id: "golem", kind: "hero", round: "r1", decision: "approved", views: ["front", "back"] },
    { id: "lantern", kind: "prop", round: "r1", decision: "approved" },
    { id: "crate", kind: "prop", round: "r3", decision: "approved" },
    { id: "barrel", kind: "prop", round: "r1", decision: "comment" },
    { id: "banner", kind: "prop", round: "r1", decision: "approved", views: ["front", "back"] },
  ]);
  const world = makeWorld();
  isolate();
  queue(world, turnBatch(source, ["barrel"], syntheticRenders()));
  const report = await run(world);
  assert.deepEqual(report.failed, []);

  const dataset = recordOf(world, "turn-dataset");
  assert.equal(dataset.state, "checked");
  const pairs = JSON.parse(
    readFileSync(join(world.store, "turn-lora", "turn-dataset", "r1", "pairs.json"), "utf8"),
  ) as {
    asset: string;
    side: string;
    caption: string;
    held_out: boolean;
    synthetic: boolean;
    source: string;
    target: string;
  }[];
  const named = pairs.map(
    (pair) => `${pair.asset}:${pair.side}:${pair.held_out ? "held" : "train"}${pair.synthetic ? ":synthetic" : ""}`,
  );
  assert.deepEqual(named.sort(), [
    "banner:back:train",
    "crate:back:held",
    "crate:left:held",
    "crate:right:held",
    "golem:back:train",
    "knight:back:train",
    "knight:right:train",
    "lantern:back:train",
    "lantern:left:train",
    "lantern:right:train",
    "toy-robot:back:train:synthetic",
    "toy-robot:left:train:synthetic",
    "toy-robot:right:train:synthetic",
  ]);
  const robotLeft = pairs.find((pair) => pair.asset === "toy-robot" && pair.side === "left");
  assert.equal(robotLeft?.target, "synthetic/toy-robot/left.png");
  assert.match(robotLeft?.caption ?? "", /nose points left\. a toy robot standing in a neutral A pose/);
  assert.equal(dataset.metrics.synthetic_pairs, 3);
  const knightRight = pairs.find((pair) => pair.asset === "knight" && pair.side === "right");
  assert.match(knightRight?.caption ?? "", /nose points right.*neutral A pose/);
  const lanternLeft = pairs.find((pair) => pair.asset === "lantern" && pair.side === "left");
  assert.doesNotMatch(lanternLeft?.caption ?? "", /A pose/);
  const golemBack = pairs.find((pair) => pair.asset === "golem");
  assert.doesNotMatch(golemBack?.caption ?? "", /A pose/);
  assert.deepEqual(dataset.metrics.pose_breaks, [{ asset: "knight", views: ["left"] }]);
  assert.deepEqual(dataset.metrics.evaluate, ["barrel"]);

  const lora = recordOf(world, "turn-lora");
  assert.equal(lora.state, "checked");
  const adapter = lora.outputs["turn-lora/r1/adapter.safetensors"];
  assert.ok(adapter, "the adapter is an output");
  const bytes = readFileSync(join(world.store, "turn-lora", "turn-lora", "r1", "adapter.safetensors"));
  assert.equal(adapter, createHash("sha256").update(bytes).digest("hex"));
  assert.equal(lora.metrics.adapter_sha256, adapter);

  const files = (lora.metrics.dataset as { files: { path: string; sha256: string; held_out: boolean }[] }).files;
  assert.ok(files.some((file) => file.held_out && file.path.includes("crate")));
  assert.ok(files.every((file) => file.held_out === file.path.includes("crate")));
  const synthetic = (lora.metrics.dataset as { files: { path: string; synthetic: boolean }[] }).files;
  assert.ok(synthetic.every((file) => file.synthetic === file.path.includes("/synthetic/")));
  assert.ok(synthetic.some((file) => file.synthetic));
  const series = lora.metrics.series as { loss: [number, number][] };
  assert.deepEqual(
    series.loss.map(([step]) => step),
    [10, 20, 30],
  );
  const evaluation = lora.metrics.evaluation as Record<string, { baseline: number; candidate: number }>;
  for (const measure of ["held_out_silhouette_iou", "near_copy_views"])
    assert.deepEqual(Object.keys(evaluation[measure] ?? {}).sort(), ["baseline", "candidate"]);
  assert.match(String(lora.metrics.verdict), /^(keep|drop): /);
  assert.ok(Object.keys(lora.outputs).some((name) => name.startsWith("turn-lora/r1/samples/")));
});

test("training pauses at its checkpoint while another process holds the GPU, and the next run resumes from there", async () => {
  const source = sourceStore([
    { id: "lantern", kind: "prop", round: "r1", decision: "approved" },
    { id: "crate", kind: "prop", round: "r1", decision: "approved" },
    { id: "barrel", kind: "prop", round: "r1", decision: "comment" },
  ]);
  const world = makeWorld();
  const gpuUsers = isolate();
  queue(world, turnBatch(source));

  gpuUsers("4242, 5100\\n");
  const waiting = await run(world);
  assert.match(waiting.failed[0]?.error ?? "", /waiting before loading for another GPU user: pid 4242/);

  gpuUsers("4242, 5100\\n", 2);
  const paused = await run(world);
  assert.equal(paused.failed.length, 1);
  assert.match(paused.failed[0]?.error ?? "", /paused at step 10 for another GPU user: pid 4242 \(5100 MiB\)/);

  gpuUsers("");
  assert.deepEqual((await run(world)).failed, []);
  const lora = recordOf(world, "turn-lora");
  assert.deepEqual(
    (lora.metrics.series as { loss: [number, number][] }).loss.map(([step]) => step),
    [10, 20, 30],
  );
  assert.ok(lora.outputs["turn-lora/r1/samples/step-00010.png"], "the sample from before the pause is kept");
});

test("the previous release's variable names still point at the GPU probe", async () => {
  const source = sourceStore([
    { id: "lantern", kind: "prop", round: "r1", decision: "approved" },
    { id: "crate", kind: "prop", round: "r1", decision: "approved" },
    { id: "barrel", kind: "prop", round: "r1", decision: "comment" },
  ]);
  const world = makeWorld();
  const gpuUsers = isolate("ASSETSMITH");
  queue(world, turnBatch(source));
  gpuUsers("4242, 5100\\n");
  const waiting = await run(world);
  assert.match(waiting.failed[0]?.error ?? "", /waiting before loading for another GPU user: pid 4242/);
});

test("an asset to evaluate that has trained pairs is refused, since the adapter has seen its turns", async () => {
  const source = sourceStore([
    { id: "lantern", kind: "prop", round: "r1", decision: "approved" },
    { id: "crate", kind: "prop", round: "r1", decision: "approved" },
  ]);
  const world = makeWorld();
  isolate();
  queue(world, turnBatch(source, ["lantern"]));
  const report = await run(world);
  assert.match(report.failed[0]?.error ?? "", /lantern is in evaluate and has trained pairs/);
});

test("an asset with an image its model's licence bars from training gives no pair", async () => {
  isolate();
  const world = makeWorld();
  const source = sourceStore([
    { id: "knight", kind: "prop", round: "r2", decision: "approved" },
    { id: "lantern", kind: "prop", round: "r1", decision: "approved" },
    { id: "barrel", kind: "prop", round: "r1", decision: "comment" },
  ]);
  const manifest = join(source.store, "knight", "manifest.json");
  const drawn = JSON.parse(readFileSync(manifest, "utf8"));
  const provenance = { model_revision: "black-forest-labs/flux-3-image-klein@0123" };
  writeFileSync(manifest, JSON.stringify({ ...drawn, rounds: { "final-1": { stages: { final: { provenance } } } } }));

  queue(world, turnBatch(source));
  await run(world);

  const { metrics } = recordOf(world, "turn-dataset");
  assert.deepEqual(metrics.barred_by_licence, ["knight"]);
});

test("rendered pairs are refused when their id names a held-out or approved asset, repeats, or is not a plain name", async () => {
  const source = sourceStore([
    { id: "lantern", kind: "prop", round: "r1", decision: "approved" },
    { id: "crate", kind: "prop", round: "r1", decision: "approved" },
    { id: "barrel", kind: "prop", round: "r1", decision: "comment" },
  ]);
  const [render] = syntheticRenders() as { id: string }[];
  for (const [ids, refusal] of [
    [["crate"], /synthetic crate: the id names an asset of the store/],
    [["lantern"], /synthetic lantern: the id names an asset of the store/],
    [["toy-robot", "toy-robot"], /synthetic toy-robot: the id is given twice/],
    [["../escape"], /synthetic \.\.\/escape: an id is lower-case letters, digits, dots, dashes and underscores/],
  ] as const) {
    const world = makeWorld();
    isolate();
    queue(
      world,
      turnBatch(
        source,
        ["barrel"],
        ids.map((id) => ({ ...render, id })),
      ),
    );
    const report = await run(world);
    assert.match(report.failed[0]?.error ?? "", refusal);
  }
});

test("the adapter lands as the only output besides samples and drawings, with no staging folder left", async () => {
  const source = sourceStore([
    { id: "lantern", kind: "prop", round: "r1", decision: "approved" },
    { id: "crate", kind: "prop", round: "r1", decision: "approved" },
    { id: "barrel", kind: "prop", round: "r1", decision: "comment" },
  ]);
  const world = makeWorld();
  isolate();
  queue(world, turnBatch(source));
  assert.deepEqual((await run(world)).failed, []);
  const lora = recordOf(world, "turn-lora");
  assert.deepEqual(
    Object.keys(lora.outputs).filter((name) => !name.includes("/samples/") && !name.includes("/eval/")),
    ["turn-lora/r1/adapter.safetensors"],
  );
});
