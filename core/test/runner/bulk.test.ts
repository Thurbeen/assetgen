import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { jobsFolder, keepApprovedImages, newFileIn, placeOf, useBulkRoot } from "../../src/bulk.ts";
import { recordReview } from "../../src/runner/reviews.ts";
import type { VerifyReport } from "../../src/verify.ts";
import { addBatch, batch, cli, cliJson, makeWorld, readManifestJson, stage, tempDir } from "./support.ts";

test("new outputs go to the bulk root, the store keeps the manifest, and an approved image comes back to the store", () => {
  const bulk = join(tempDir("bulk"), "assets", "fixture");
  const world = makeWorld();
  world.env = { ...world.env, BULK_ROOT: bulk };
  const stages = [
    stage("shape", { params: { files: ["model.glb", "front.png"] }, gate: "owner" }),
    stage("lod", { needs: ["shape"] }),
  ];
  assert.equal(addBatch(world, batch(world, "b1", ["anvil"], stages)).code, 0);

  const run = cli(world, "run");
  assert.equal(run.code, 0, run.stderr);
  const shape = readManifestJson(world, "anvil").rounds.r1?.stages.shape;
  assert.deepEqual(Object.keys(shape?.outputs ?? {}).sort(), ["shape/r1/front.png", "shape/r1/model.glb"]);
  assert.ok(existsSync(join(bulk, "anvil", "shape", "r1", "model.glb")));
  assert.ok(existsSync(join(bulk, "anvil", "shape", "r1", "front.png")));
  assert.equal(existsSync(join(world.store, "anvil", "shape")), false);
  assert.equal(existsSync(join(world.store, "_pipeline", "jobs")), false);

  const verified = cliJson<VerifyReport>(world, "verify");
  assert.equal(verified.code, 0, JSON.stringify(verified.report));

  useBulkRoot(world.store, bulk);
  assert.equal(placeOf(world.store, "anvil/shape/r1/front.png"), "bulk");
  recordReview(world.store, {
    asset: "anvil",
    round: "r1",
    stage: "shape",
    decision: "approved",
    comment: "",
    by: "owner",
  });
  assert.equal(placeOf(world.store, "anvil/shape/r1/front.png"), "synced");
  assert.equal(placeOf(world.store, "anvil/shape/r1/model.glb"), "bulk");
  assert.equal(
    readFileSync(join(world.store, "anvil", "shape", "r1", "front.png"), "utf8"),
    readFileSync(join(bulk, "anvil", "shape", "r1", "front.png"), "utf8"),
  );

  const after = cli(world, "run");
  assert.equal(after.code, 0, after.stderr);
  assert.ok(readManifestJson(world, "anvil").rounds.r1?.stages.lod?.outputs);
  assert.ok(existsSync(join(bulk, "anvil", "lod", "r1", "lod.txt")));
});

test("without a bulk root every output stays in the store", () => {
  const world = makeWorld();
  assert.equal(addBatch(world, batch(world, "b1", ["anvil"], [stage("shape")])).code, 0);
  assert.equal(cli(world, "run").code, 0);
  assert.ok(existsSync(join(world.store, "anvil", "shape", "r1", "shape.txt")));
  assert.equal(placeOf(world.store, "anvil/shape/r1/shape.txt"), "synced");
});

test("a path the store already holds is rewritten there, and job folders are read from the bulk root first", () => {
  const root = tempDir("places");
  const store = join(root, "store");
  const bulk = join(root, "bulk");
  for (const folder of [
    join(store, "anvil", "shape", "r1"),
    join(store, "_pipeline", "jobs", "k"),
    join(bulk, "_pipeline", "jobs", "k"),
  ])
    mkdirSync(folder, { recursive: true });
  writeFileSync(join(store, "anvil", "shape", "r1", "model.glb"), "old");
  writeFileSync(join(store, "_pipeline", "jobs", "k", "progress.json"), "{}");
  writeFileSync(join(bulk, "_pipeline", "jobs", "k", "progress.json"), "{}");
  useBulkRoot(store, bulk);
  assert.equal(newFileIn(store, "anvil/shape/r1/model.glb"), join(store, "anvil", "shape", "r1", "model.glb"));
  assert.equal(newFileIn(store, "anvil/shape/r1/new.glb"), join(bulk, "anvil", "shape", "r1", "new.glb"));
  assert.equal(placeOf(store, "_pipeline/jobs/k/progress.json"), "bulk");
  assert.equal(jobsFolder(store), join(bulk, "_pipeline", "jobs"));
});

test("a runner started from the CLI finds its bulk root in the project config, and warns when there is none", () => {
  const world = makeWorld();
  const bulkRoot = join(tempDir("machine-bulk"), "assets");
  const config = join(tempDir("config"), "projects.json");
  writeFileSync(config, JSON.stringify({ bulk_root: bulkRoot, projects: [{ id: "demo", store: world.store }] }));
  assert.equal(addBatch(world, batch(world, "b1", ["anvil"], [stage("shape")])).code, 0);

  world.env = { ...world.env, THURCAST_DASHBOARD_CONFIG: config };
  const run = cli(world, "run");
  assert.equal(run.code, 0, run.stderr);
  assert.ok(existsSync(join(bulkRoot, "demo", "anvil", "shape", "r1", "shape.txt")));
  assert.equal(existsSync(join(world.store, "anvil", "shape")), false);
  assert.doesNotMatch(run.stderr, /no bulk root/);

  const alone = makeWorld();
  assert.equal(addBatch(alone, batch(alone, "b1", ["anvil"], [stage("shape")])).code, 0);
  const unset = cli(alone, "run");
  assert.equal(unset.code, 0, unset.stderr);
  assert.match(unset.stderr, /no bulk root/);
  assert.ok(unset.stderr.includes(alone.store));
});

test("bulk paths in the project config expand ~/, and a broken config is a clear refusal", () => {
  const world = makeWorld();
  const config = join(tempDir("config"), "projects.json");
  writeFileSync(config, JSON.stringify({ bulk_root: "~/bulk", projects: [{ id: "demo", store: world.store }] }));
  assert.equal(addBatch(world, batch(world, "b1", ["anvil"], [stage("shape")])).code, 0);
  world.env = { ...world.env, THURCAST_DASHBOARD_CONFIG: config };
  assert.equal(cli(world, "run").code, 0);
  assert.ok(existsSync(join(world.env.HOME as string, "bulk", "demo", "anvil", "shape", "r1", "shape.txt")));

  writeFileSync(config, JSON.stringify({ bulk: "~/single" }));
  assert.equal(addBatch(world, batch(world, "b2", ["crate"], [stage("shape")])).code, 0);
  assert.equal(cli(world, "run").code, 0);
  assert.ok(existsSync(join(world.env.HOME as string, "single", "crate", "shape", "r1", "shape.txt")));

  writeFileSync(config, "{ not json");
  const broken = cli(world, "status");
  assert.equal(broken.code, 2, broken.stderr);
  assert.match(broken.stderr, /cannot be read/);
});

test("a picture that changed in the bulk folder is not copied, and one that cannot be copied leaves the approval", () => {
  const world = makeWorld();
  const bulk = tempDir("bulk-changed");
  const env = { ...world.env, BULK_ROOT: bulk };
  const concept = stage("concept", { params: { files: ["picture.png", "side.png"] } });
  assert.equal(addBatch(world, batch(world, "b1", ["anvil", "kettle"], [concept])).code, 0);
  assert.equal(cli({ ...world, env }, "run").code, 0);
  useBulkRoot(world.store, bulk);
  const picture = (asset: string) => join(asset, "concept", "r1", "picture.png");
  const outputs = readManifestJson(world, "anvil").rounds.r1?.stages.concept?.outputs ?? {};
  writeFileSync(join(bulk, picture("anvil")), "another picture");
  assert.throws(() => keepApprovedImages(world.store, "anvil", outputs), /changed since it was made/);
  assert.equal(existsSync(join(world.store, picture("anvil"))), false);
  assert.ok(existsSync(join(world.store, "anvil", "concept", "r1", "side.png")), "the others are copied");

  mkdirSync(join(world.store, "kettle"), { recursive: true });
  writeFileSync(join(world.store, "kettle", "concept"), "in the way");
  const asked = {
    asset: "kettle",
    round: "r1",
    stage: "concept",
    decision: "approved",
    comment: "",
    by: "owner",
  } as const;
  assert.match(recordReview(world.store, asked).not_copied ?? "", /kettle/);
});
