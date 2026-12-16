import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type ProjectAsset, readProject, viewChecklist, viewsOf } from "../src/project/index.ts";
import { type KleinAsset, kleinBatch } from "../src/workers/klein/index.ts";
import { readManifestJson, type World } from "../test/runner/support.ts";
import { queue, run, world as newWorld } from "./support.ts";

const EXAMPLE = join(import.meta.dirname, "..", "..", "examples", "tabletop");
const project = readProject(join(EXAMPLE, "project.json"));
const assets: KleinAsset[] = JSON.parse(readFileSync(join(EXAMPLE, "assets.json"), "utf8"));

type Draws = { output: string; prompt: string }[];
const recorded = (world: World, id: string, stage: string) => {
  const record = readManifestJson(world, id).rounds.r1?.stages[stage];
  assert.ok(record, `${id} has no ${stage} record`);
  return record;
};
const promptOf = (world: World, id: string, stage: string, output: string) =>
  (recorded(world, id, stage).params.draws as Draws).find((draw) => draw.output === output)?.prompt ?? "";

test("the example project runs through the pipeline with its own kinds, views, pose and style", async () => {
  const { world, worker } = await newWorld();
  const batch = kleinBatch({
    name: "tabletop-1",
    project: project.name,
    round: "r1",
    url: worker.url,
    profile: project,
    assets,
    gates: { concept: "checks", views: "checks" },
  });
  queue(world, batch);
  assert.deepEqual((await run(world)).failed, []);

  const drawn = (id: string) =>
    Object.keys(recorded(world, id, "views").outputs)
      .map((path) => path.replace("views/r1/", ""))
      .sort();
  assert.deepEqual(drawn("scout"), ["concept_back.png", "concept_left.png", "concept_right.png"]);
  assert.deepEqual(drawn("dung-beetle"), ["concept_left.png", "concept_right.png", "concept_top.png"]);
  assert.deepEqual(drawn("coin-token"), ["concept_top.png"]);
  assert.deepEqual(drawn("paper-lamp"), ["concept_left.png"], "an asset's own views win over its kind's");

  const scoutConcept = promptOf(world, "scout", "concept", "concept.png");
  assert.match(scoutConcept, /the subject facing the viewer/, "the concept is drawn under the front view rule");
  assert.match(scoutConcept, /T pose/);
  assert.match(scoutConcept, /hands open/);
  assert.match(scoutConcept, /pastel mint/);
  assert.doesNotMatch(scoutConcept, /A pose/);
  assert.match(promptOf(world, "dung-beetle", "concept", "concept.png"), /rig-ready rest pose/);
  assert.doesNotMatch(promptOf(world, "coin-token", "concept", "concept.png"), /pose/);

  const scoutLeft = promptOf(world, "scout", "views-draw", "concept_left.png");
  assert.match(scoutLeft, /faces the left edge of the image/);
  assert.match(scoutLeft, /not a three-quarter view/);
  assert.match(scoutLeft, /T pose/, "every view of an animated asset keeps the rig-ready pose");
  assert.match(scoutLeft, /same painted base/);
  assert.doesNotMatch(scoutLeft, /facing the viewer/, "a front phrase is dropped from a side prompt");
  const scoutRight = promptOf(world, "scout", "views-draw", "concept_right.png");
  assert.match(scoutRight, /faces the right edge of the image/);
  assert.doesNotMatch(scoutRight, /faces the left edge/);

  const token = assets.find((asset) => asset.id === "coin-token") as ProjectAsset;
  assert.deepEqual(viewsOf(project, token), ["front", "top"]);
  const checklist = viewChecklist(project, token);
  assert.deepEqual(
    checklist.views.map((view) => view.view),
    ["front", "top"],
  );
  assert.equal(checklist.pose, undefined);
});
