import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { parseProject } from "../../src/project/index.ts";
import type { RunReport } from "../../src/runner/runner.ts";
import { runnerLockName, tryLock } from "../../src/runner/lock.ts";
import { recordReview } from "../../src/runner/reviews.ts";
import { workflowReport } from "../../src/workflow.ts";
import type { Batch, QueueEntry } from "../../src/runner/schema.ts";
import { batchA } from "../../src/workers/klein/index.ts";
import { batchBTemplate as batchBShapeTries } from "../../src/shape-tries.ts";
import { writeTries } from "./shape-tries-fixture.ts";
import { addBatch, cli, cliJson, fakeWorker, readManifestJson, stage, tempDir, type World } from "../runner/support.ts";
import { enabled, present, standInCutout, rentalWorld, rentedWorker, startProvider, writeSettings } from "./support.ts";

const profile = parseProject(join(import.meta.dirname, "..", "..", "..", "examples", "tabletop", "project.json"));
const PREVIEW = "preview/r1/design-1.png";
const SIDES = ["back", "left", "right"];
const filesOf = (seed: number) =>
  [`seed-${seed}`, ...SIDES.map((side) => `seed-${seed}-${side}`)].flatMap((name) => [
    `${name}.cutout.png`,
    `${name}.matte.png`,
  ]);

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

async function gate2Waits(t: TestContext): Promise<World> {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider));
  mkdirSync(join(world.store, "scout", "preview", "r1"), { recursive: true });
  writeFileSync(join(world.store, "scout", PREVIEW), "design 1");
  addBatch(
    world,
    batchA({
      name: "a1",
      project: "Tabletop",
      round: "r1",
      profile,
      rental: present(rentedWorker().rental),
      cutout: standInCutout(world),
      assets: [
        {
          id: "scout",
          kind: "meeple",
          prompt: "a scout",
          seed: 3,
          reference: { file: PREVIEW, sha256: sha256("design 1") },
        },
      ],
    }),
  );
  const run = cliJson<RunReport>(world, "run");
  assert.equal(run.code, 0, run.stderr + JSON.stringify(run.report));
  return world;
}

function batchBTemplate(world: World): string {
  const template: Omit<Batch, "assets"> = {
    version: 2,
    name: "b",
    project: "Tabletop",
    round: "r1",
    workers: { fake: fakeWorker(world) },
    stages: [stage("shape", { params: { files: ["shape.txt"] } })],
  };
  const path = join(tempDir("template"), "batch-b.json");
  writeFileSync(path, JSON.stringify(template));
  return path;
}

const cutoutOf = (world: World) => present(readManifestJson(world, "scout").rounds["r1"]?.stages["cutout"]);
const queued = (world: World) => readdirSync(join(world.store, "_pipeline", "queue")).sort();

test("gate 2 cuts out both HQ seeds and their views at home, asks nobody and queues nothing", async (t) => {
  const world = await gate2Waits(t);

  const cutout = cutoutOf(world);
  assert.equal(cutout.state, "checked");
  assert.deepEqual(
    Object.keys(cutout.outputs).sort(),
    [...filesOf(1), ...filesOf(2)].map((file) => `cutout/r1/${file}`).sort(),
  );
  assert.deepEqual(queued(world), ["a1.json"]);
  const { gates, assets } = workflowReport(world.store);
  assert.deepEqual(gates.find((gate) => gate.id === "gate-2")?.waiting, []);
  assert.deepEqual(
    assets.map(({ asset, stage, status }) => ({ asset, stage, status })),
    [{ asset: "scout", stage: "cutout", status: "stopped" }],
  );
});

test("an approval at gate 2 that names no kept seed is refused and queues nothing", async (t) => {
  const world = await gate2Waits(t);

  const approval = cli(world, "gate-2", "approve", "scout", "r1", batchBTemplate(world), "--comment", "clean");

  assert.equal(approval.code, 1, approval.stdout);
  assert.match(approval.stderr, /names no kept seed/);
  assert.deepEqual(queued(world), ["a1.json"]);
  assert.equal(existsSync(join(world.store, "_pipeline", "reviews.json")), false);
});

test("approving gate 2 with a seed queues batch B with that seed's cutouts only", async (t) => {
  const world = await gate2Waits(t);

  const approval = cli(
    world,
    "gate-2",
    "approve",
    "scout",
    "r1",
    batchBTemplate(world),
    "--seed",
    "2",
    "--comment",
    "clean",
  );

  assert.equal(approval.code, 0, approval.stderr);
  assert.deepEqual(queued(world), ["a1.json", "b-scout.json"]);
  const scout = workflowReport(world.store).assets.find((position) => position.asset === "scout");
  assert.deepEqual({ lane: scout?.lane, gate: scout?.gate }, { lane: "batch-b", gate: undefined });
  const run = cliJson<RunReport>(world, "run");
  assert.equal(run.code, 0, run.stderr + JSON.stringify(run.report));
  assert.equal(cutoutOf(world).state, "approved");
  const shape = present(readManifestJson(world, "scout").rounds["r1"]?.stages["shape"]) as unknown as {
    inputs: Record<string, string>;
  };
  assert.deepEqual(
    shape.inputs,
    Object.fromEntries(
      filesOf(2).map((file) => [
        `cutout/${file}`,
        sha256(readFileSync(join(world.store, "scout", "cutout", "r1", file))),
      ]),
    ),
  );
});

test("changing any cutout after gate 2 voids the approval and batch B waits", async (t) => {
  const world = await gate2Waits(t);
  assert.equal(
    cli(world, "gate-2", "approve", "scout", "r1", batchBTemplate(world), "--seed", "2", "--comment", "clean").code,
    0,
  );
  writeFileSync(join(world.store, "scout", "cutout", "r1", "seed-1-left.cutout.png"), "touched up by hand");

  const run = cliJson<RunReport>(world, "run");

  assert.equal(cutoutOf(world).state, "checked");
  assert.equal(readManifestJson(world, "scout").rounds["r1"]?.stages["shape"], undefined);
  assert.match(
    run.report.waiting.find((waiting) => waiting.stage === "shape")?.reason ?? "",
    /cutout in round r1 is checked: this batch waits for its approval/,
  );
});

test("the plain stage approval the dashboard sends is refused at gate 2, because it names no seed", async (t) => {
  const world = await gate2Waits(t);

  assert.throws(
    () =>
      recordReview(world.store, {
        asset: "scout",
        round: "r1",
        stage: "cutout",
        decision: "approved",
        comment: "",
        by: "owner",
      }),
    /gate 2 of scout is approved with its kept seed: thurcast gate-2 approve/,
  );
  assert.equal(existsSync(join(world.store, "_pipeline", "reviews.json")), false);
});

test("approving gate 2 again with the other seed replaces batch B", async (t) => {
  const world = await gate2Waits(t);
  const template = batchBTemplate(world);
  assert.equal(cli(world, "gate-2", "approve", "scout", "r1", template, "--seed", "2", "--comment", "clean").code, 0);

  const again = cli(world, "gate-2", "approve", "scout", "r1", template, "--seed", "1", "--comment", "clean");

  assert.equal(again.code, 0, again.stderr);
  assert.deepEqual(queued(world), ["a1.json", "b-scout.json"]);
  const run = cliJson<RunReport>(world, "run");
  assert.equal(run.code, 0, run.stderr + JSON.stringify(run.report));
  const shape = present(readManifestJson(world, "scout").rounds["r1"]?.stages["shape"]) as unknown as {
    inputs: Record<string, string>;
  };
  assert.deepEqual(
    Object.keys(shape.inputs).sort(),
    filesOf(1)
      .map((file) => `cutout/${file}`)
      .sort(),
  );
});

test("a seed that is not a whole number is refused", async (t) => {
  const world = await gate2Waits(t);

  const approval = cli(
    world,
    "gate-2",
    "approve",
    "scout",
    "r1",
    batchBTemplate(world),
    "--seed",
    "2x",
    "--comment",
    "clean",
  );

  assert.equal(approval.code, 2);
  assert.deepEqual(queued(world), ["a1.json"]);
});

test("batch B is not replaced while a runner works on the store", async (t) => {
  const world = await gate2Waits(t);
  const template = batchBTemplate(world);
  assert.equal(cli(world, "gate-2", "approve", "scout", "r1", template, "--seed", "2", "--comment", "clean").code, 0);
  const before = readFileSync(join(world.store, "_pipeline", "queue", "b-scout.json"), "utf8");
  const runner = await tryLock(runnerLockName(world.store), "test runner");
  assert.ok("release" in runner);
  t.after(() => runner.release());

  const again = cli(world, "gate-2", "approve", "scout", "r1", template, "--seed", "1", "--comment", "clean");

  assert.equal(again.code, 1);
  assert.match(again.stderr, /a runner is working on the store/);
  assert.equal(readFileSync(join(world.store, "_pipeline", "queue", "b-scout.json"), "utf8"), before);
});

test("approving gate 2 again after the winner keeps the try the owner picked for the texture", async (t) => {
  const world = await gate2Waits(t);
  const shapeTries = batchBShapeTries({
    name: "b",
    project: "Tabletop",
    round: "r1",
    tries: 3,
    shape: fakeWorker(world),
    texture: fakeWorker(world),
  });
  const copies = await writeTries();
  const template = join(tempDir("template"), "batch-b.json");
  writeFileSync(
    template,
    JSON.stringify({
      ...shapeTries,
      stages: shapeTries.stages.map((each) => ({
        ...each,
        placement: "local",
        params: each.stage === "shape" ? { ...each.params, copies } : each.params,
      })),
    }),
  );
  assert.equal(cli(world, "gate-2", "approve", "scout", "r1", template, "--seed", "2", "--comment", "clean").code, 0);
  assert.equal(cliJson<RunReport>(world, "run").code, 0);
  const pick = cli(world, "winner", "approve", "scout", "r1", "--try", "3", "--comment", "clean");
  assert.equal(pick.code, 0, pick.stderr);

  const again = cli(world, "gate-2", "approve", "scout", "r1", template, "--seed", "2", "--comment", "clean");
  assert.equal(again.code, 0, again.stderr);
  const run = cliJson<RunReport>(world, "run");

  assert.equal(run.code, 0, run.stderr + JSON.stringify(run.report));
  const texture = present(readManifestJson(world, "scout").rounds["r1"]?.stages["texture"]) as unknown as {
    inputs: Record<string, string>;
  };
  assert.deepEqual(
    Object.keys(texture.inputs).filter((name) => name.startsWith("shape/")),
    ["shape/try-3.glb"],
  );
});

test("another seed for a batch B that is stopped replaces the seed, and the batch stays stopped", async (t) => {
  const world = await gate2Waits(t);
  const keep = (seed: string) =>
    cli(world, "gate-2", "approve", "scout", "r1", batchBTemplate(world), "--seed", seed, "--comment", "clean");
  assert.equal(keep("2").code, 0);
  assert.equal(cli(world, "stop", "--batch", "b-scout", "--reason", "later").code, 0);

  const again = keep("1");

  assert.equal(again.code, 0, again.stderr);
  const file = join(world.store, "_pipeline", "queue", "b-scout.json");
  const { state, stop, batch } = JSON.parse(readFileSync(file, "utf8")) as QueueEntry;
  assert.deepEqual([state, stop?.reason], ["stopped", "later"]);
  const pinned = Object.keys(batch.assets[0]?.inputs?.["shape"] ?? {});
  assert.deepEqual(
    pinned.sort(),
    filesOf(1)
      .map((file) => `cutout/${file}`)
      .sort(),
  );
});
