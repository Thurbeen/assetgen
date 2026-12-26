import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  addBatch,
  batch,
  cli,
  fakeWorker,
  makeWorld,
  readManifestJson,
  review,
  stage,
  tempDir,
  type World,
} from "../../core/test/runner/support.ts";
import { pipelineSavedByAnEarlierRelease } from "../../core/test/saved-pipeline.ts";
import { keepVersion } from "../../core/src/current-version.ts";
import { loadManifest } from "../../core/src/runner/plan.ts";
import { versionsOf } from "../../core/src/versions.ts";
import { loadDashboard } from "../src/config.ts";
import { inbox } from "../src/inbox.ts";
import { workflowGraph } from "../src/steps.ts";
import { status } from "../src/status.ts";

type Config = Parameters<typeof inbox>[0];
type Stages = ReturnType<typeof stage>[];

const REASON = "out of memory";
const step = (name: string, more: object = {}) =>
  stage(name, { params: { files: [name === "shape" ? "model.glb" : "a.png"] }, ...more });
const after = (need: string, more: object = {}) => ({ needs: [need], ...more });
const OWNER = { gate: "owner" };

const CASES: { said: string; fails: string; stages: Stages }[] = [
  {
    said: "views fails, and a later step has an owner gate",
    fails: "views",
    stages: [step("concept"), step("views", after("concept")), step("shape", after("views", OWNER))],
  },
  {
    said: "views fails, and the later step asks nobody",
    fails: "views",
    stages: [step("concept"), step("views", after("concept")), step("shape", after("views"))],
  },
  {
    said: "views fails at its own owner gate",
    fails: "views",
    stages: [step("concept"), step("views", after("concept", OWNER))],
  },
  {
    said: "views fails while a picture beside it waits",
    fails: "views",
    stages: [step("concept", OWNER), step("views")],
  },
  {
    said: "engrave fails in a batch that asks nobody",
    fails: "engrave",
    stages: [step("weld"), step("engrave", after("weld"))],
  },
  {
    said: "engrave fails, and a later step has an owner gate",
    fails: "engrave",
    stages: [step("weld"), step("engrave", after("weld")), step("polish", after("engrave", OWNER))],
  },
];

function storeWhere(fails: string, stages: Stages) {
  const world = makeWorld();
  const lantern = { id: "lantern", kind: "prop", params: { [fails]: { fail: REASON } } };
  const added = addBatch(world, batch(world, "lamps-1", [lantern], stages, { workers: { fake: fakeWorker(world) } }));
  assert.equal(added.code, 0, added.stderr);
  cli(world, "run");
  pipelineSavedByAnEarlierRelease(world.store);
  const file = join(tempDir("review-failed"), "dashboard.json");
  writeFileSync(file, JSON.stringify({ projects: [{ id: "demo", name: "Demo", store: world.store }] }));
  return { world, config: loadDashboard(file, undefined).projects[0] as Config };
}

const failedIn = (config: Config) =>
  inbox(config).groups.flatMap(({ failed }) => failed.map(({ asset, stage, reason }) => ({ asset, stage, reason })));

describe("Review lists a failed step of the version it asks about", () => {
  for (const { said, fails, stages } of CASES)
    test(said, () => {
      const { config } = storeWhere(fails, stages);
      assert.deepEqual(failedIn(config), [{ asset: "lantern", stage: fails, reason: REASON }]);
      assert.equal(status(config).batches[0]?.stages.failed, 1);
    });
});

test("a failed step of a version that a newer one replaced leaves the list", () => {
  const { world, config } = storeWhere("views", [step("concept"), step("views", after("concept"))]);
  assert.equal(failedIn(config).length, 1);
  const redrawn = { id: "lantern", kind: "prop", params: { concept: { seed: 2 } } };
  const again = batch(world, "lamps-2", [redrawn], [step("concept"), step("poster", after("concept", OWNER))], {
    round: "r2",
  });
  assert.equal(addBatch(world, again).code, 0);
  cli(world, "run");
  assert.equal(versionsOf(loadManifest(world.store, "lantern")).length, 2);
  assert.deepEqual(failedIn(config), []);
});

type Params = Record<string, Record<string, unknown>>;
const lantern = (params: Params) => ({ id: "lantern", kind: "prop", params });
const runAgain = (world: World, name: string, round: string, params: Params, stages: Stages) => {
  const next = batch(world, name, [lantern(params)], stages, { round, workers: { fake: fakeWorker(world) } });
  assert.equal(addBatch(world, next).code, 0);
  cli(world, "run");
};

test("a new picture does not take a failed 3D step off the list", () => {
  const { world, config } = storeWhere("shape", [step("concept"), step("shape", after("concept", OWNER))]);
  runAgain(world, "lamps-2", "r2", { concept: { seed: 2 } }, [step("concept", OWNER)]);
  const { groups, total } = inbox(config);
  assert.equal(total, 1);
  assert.deepEqual(
    groups.flatMap(({ failed }) => failed.map(({ stage, type }) => [stage, type])),
    [["shape", "3d"]],
  );
});

test("a redo whose rerun failed stays in Decided once a newer version took the failure off the list", () => {
  const { world, config } = storeWhere("none", [step("concept"), step("polish", after("concept"))]);
  const outputs = readManifestJson(world, "lantern").rounds.r1?.stages.polish?.outputs ?? {};
  review(world, [{ asset: "lantern", stage: "polish", decision: "redo", outputs, comment: "smoother" }]);
  const again = [step("concept"), step("polish", after("concept"))];
  runAgain(world, "lamps-2", "r2", { polish: { fail: REASON, seed: 3 } }, again);
  const redone = () => inbox(config).groups.flatMap(({ decided }) => decided.map(({ stage, note }) => [stage, note]));
  assert.deepEqual([failedIn(config).length, redone()], [1, []]);
  const poster = [step("concept"), step("poster", after("concept", OWNER))];
  runAgain(world, "lamps-3", "r3", { concept: { seed: 9 } }, poster);
  assert.deepEqual([failedIn(config).length, redone()], [0, [["polish", "smoother"]]]);
});

test("a picked design waits at the step that followed the previews of another asset in a batch of its own", () => {
  const { world, config } = storeWhere("none", [step("preview", OWNER)]);
  const pick = (asset: string) => {
    const outputs = readManifestJson(world, asset).rounds.r1?.stages.preview?.outputs ?? {};
    review(world, [{ asset, stage: "preview", decision: "approved", outputs }]);
  };
  pick("lantern");
  runAgain(world, "lamps-2", "r2", {}, [step("concept")]);
  assert.equal(addBatch(world, batch(world, "vases-1", ["vase"], [step("preview", OWNER)])).code, 0);
  cli(world, "run");
  pick("vase");
  const concept = workflowGraph(config).nodes.find(({ id }) => id === "concept");
  assert.equal(concept?.counts.blocked, 1);
});

test("a picked design waits at the step that needs the previews, not at one before them", () => {
  const sketched = [step("brief"), step("preview", after("brief", OWNER)), step("sketch", after("preview"))];
  const { world, config } = storeWhere("none", sketched);
  assert.equal(addBatch(world, batch(world, "vases-1", ["vase"], [step("preview", OWNER)])).code, 0);
  cli(world, "run");
  const outputs = readManifestJson(world, "vase").rounds.r1?.stages.preview?.outputs ?? {};
  review(world, [{ asset: "vase", stage: "preview", decision: "approved", outputs }]);
  const blocked = workflowGraph(config).nodes.filter(({ counts }) => counts.blocked > 0);
  assert.deepEqual(
    blocked.map(({ id }) => id),
    ["sketch"],
  );
});

test("a picture that failed its checks stays a picture where the same step made a model of another asset", () => {
  const { world, config } = storeWhere("none", [step("concept"), step("polish", after("concept"))]);
  const model = stage("polish", { params: { files: ["model.glb"] } });
  assert.equal(addBatch(world, batch(world, "mugs-1", ["mug"], [model])).code, 0);
  cli(world, "run");
  const manifest = readManifestJson(world, "lantern");
  Object.assign(manifest.rounds.r1?.stages.polish ?? {}, {
    state: "produced",
    checks: [{ name: "size", value: 0, limit: 8, passed: false, message: "too small" }],
  });
  writeFileSync(join(world.store, "lantern", "manifest.json"), JSON.stringify(manifest));
  assert.deepEqual(
    inbox(config).groups.flatMap(({ failed }) => failed.map(({ stage, type }) => [stage, type])),
    [["polish", "2d"]],
  );
});

test("a failed step of the version a person keeps stays on the list when a newer version has gone past it", () => {
  const { world, config } = storeWhere("views", [step("concept"), step("views", after("concept"))]);
  runAgain(world, "lamps-2", "r2", { concept: { seed: 2 } }, [
    step("concept"),
    step("poster", after("concept", OWNER)),
  ]);
  assert.deepEqual(failedIn(config), []);
  keepVersion(world.store, "lantern", { version: 1, kept_by: "owner", was: 2 });
  assert.deepEqual(failedIn(config), [{ asset: "lantern", stage: "views", reason: REASON }]);
});
