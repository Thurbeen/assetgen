import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { addBatch, batch, cli, fakeWorker, makeWorld, stage, tempDir } from "../../core/test/runner/support.ts";
import { pipelineSavedByAnEarlierRelease } from "../../core/test/saved-pipeline.ts";
import { loadManifest } from "../../core/src/runner/plan.ts";
import { versionsOf } from "../../core/src/versions.ts";
import { loadDashboard } from "../src/config.ts";
import { inbox } from "../src/inbox.ts";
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
