import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { conceptPrompt, type ProjectAsset, readProject, viewChecklist, viewsOf } from "../src/project/index.ts";
import { type KleinAsset, kleinBatch } from "../src/workers/klein/index.ts";
import { readManifestJson, tempDir, type World } from "../test/runner/support.ts";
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
  const toadConcept = promptOf(world, "toad-guard", "concept", "concept.png");
  assert.match(toadConcept, /rig-ready rest pose/, "an asset's own body wins over its kind's");
  assert.doesNotMatch(toadConcept, /T pose/);
  assert.match(promptOf(world, "toad-guard", "views-draw", "concept_left.png"), /rig-ready rest pose/);
  assert.match(scoutConcept, /No cast shadow on the ground/, "the project's shadow rule reaches every prompt");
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

  const glow = { id: "magic-glow", kind: "glow", prompt: "A soft magic glow" };
  assert.match(conceptPrompt(project, glow), /plain black field/);
  assert.doesNotMatch(conceptPrompt(project, glow), /white background/, "a dark kind drops the project's field");
  assert.match(viewChecklist(project, glow).framing, /plain black field/);
  const felt = { id: "green-felt", kind: "felt", prompt: "Green table felt" };
  assert.match(conceptPrompt(project, felt), /full-bleed texture.*tiles/);
  assert.doesNotMatch(conceptPrompt(project, felt), /centred|white background|cast shadow/);
  const box = { id: "box-lid", kind: "box-art", prompt: "The lid of the game box" };
  assert.match(viewChecklist(project, box).framing, /full composed design/);
  assert.match(
    viewChecklist(project, { id: "cover-card", kind: "card" }).framing,
    /full composed design/,
    "an asset's own background wins",
  );
  assert.match(
    conceptPrompt(project, { ...glow, id: "x", kind: "card" }),
    /white background/,
    "the default is the field",
  );

  const card = { id: "rule-card", kind: "card" };
  assert.deepEqual(viewsOf(project, card), ["front"]);
  assert.match(viewChecklist(project, card).flat ?? "", /flat 2D image/);
});

test("project check accepts the example batch and refuses an asset of a kind the project does not declare", () => {
  const cli = join(import.meta.dirname, "..", "src", "cli.ts");
  const check = (file: string) =>
    spawnSync(process.execPath, [cli, "project", "check", join(EXAMPLE, "project.json"), file], { encoding: "utf8" });
  assert.equal(check(join(EXAMPLE, "assets.json")).status, 0);
  const stray = join(tempDir("example"), "assets.json");
  writeFileSync(stray, JSON.stringify([...assets, { id: "dice-tower", kind: "tower", prompt: "A dice tower" }]));
  const refused = check(stray);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /dice-tower \(tower\): kind not declared in Tabletop/);
});

test("the demo runs the example on the stand-in model into a store the dashboard reads", () => {
  const store = join(tempDir("demo"), "tabletop");
  const demo = spawnSync(process.execPath, [join(EXAMPLE, "demo.ts"), store], { encoding: "utf8", timeout: 120_000 });
  assert.equal(demo.status, 0, demo.stderr);
  assert.match(demo.stdout, /scout\/views/, "the run shows each step as it goes");
  const again = spawnSync(process.execPath, [join(EXAMPLE, "demo.ts"), store], { encoding: "utf8", timeout: 10_000 });
  assert.equal(again.status, 1);
  assert.match(again.stderr, /already holds a run: give the demo a new folder/);

  const coverage = JSON.parse(readFileSync(join(store, "_pipeline", "coverage.json"), "utf8"));
  assert.deepEqual(
    coverage.rows.map((row: { id: string }) => row.id),
    assets.map((asset) => asset.id),
  );
  assert.deepEqual(
    coverage.rows.find((row: { id: string }) => row.id === "scout"),
    {
      id: "scout",
      kind: "meeple",
      status: "covered",
      round: "r1",
      present: ["front", "back", "left", "right"],
    },
  );
  const dashboard = JSON.parse(readFileSync(join(store, "_pipeline", "dashboard.json"), "utf8"));
  assert.equal(dashboard.store, store);
  assert.equal(dashboard.title, "Tabletop");
  const reviewed = JSON.parse(readFileSync(join(store, dashboard.qa.reviewed), "utf8"));
  assert.ok(
    reviewed.some((image: { asset: string; view: string }) => image.asset === "scout" && image.view === "left"),
    "every view that passed the runner's checks goes to review",
  );
});
