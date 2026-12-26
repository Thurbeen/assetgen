import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { stageReview } from "../src/steps.ts";
import { readReviews } from "../../core/src/runner/plan.ts";
import { addBatch, batch, cli, makeWorld, readManifestJson, stage, tempDir } from "../../core/test/runner/support.ts";
import { answer, lines, refusal, type Side } from "./command-support.ts";
import { configFileOf, configOf } from "./replaced-store.ts";

const PROPS = ["--session", "props"];
type Shown = { seen: { asset: string; round: string; stage: string; seen: string }[] };

function made(...stages: Parameters<typeof batch>[3]): Side {
  const world = makeWorld();
  const at = { ...world, env: { ...world.env, XDG_CACHE_HOME: tempDir("seen-cache") } };
  assert.equal(addBatch(at, batch(at, "b1", ["lantern"], stages)).code, 0);
  cli(at, "run");
  return { world: at, config: configFileOf(at) };
}

const pictureAndModel = () =>
  made(
    stage("concept", { gate: "owner", params: { files: ["picture.png"] } }),
    stage("game", { gate: "owner", params: { files: ["game.glb", "report.json"] } }),
  );
const designs = () => made(stage("preview", { gate: "owner", params: { files: ["design-1.png", "design-2.png"] } }));

const shown = (at: Side, step: string, kind = "asset") =>
  answer<Shown>(at, "sheet", kind, "lantern").seen.find((each) => each.stage === step)?.seen ?? "not shown";

function drawAgainInPlace({ world }: Side, step: string, file: string) {
  const manifestFile = join(world.store, "lantern", "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
  const path = `${step}/r1/${file}`;
  writeFileSync(join(world.store, "lantern", path), "another result");
  manifest.rounds.r1.stages[step].outputs[path] = createHash("sha256").update("another result").digest("hex");
  writeFileSync(manifestFile, JSON.stringify(manifest));
}

const reviews = ({ world }: Side) => readReviews(world.store).map(({ stage: at, decision }) => `${at} ${decision}`);

test("a sheet prints one value for each step, and the decision takes it back", () => {
  const at = pictureAndModel();
  const told = lines(at, "sheet", "asset", "lantern");
  assert.match(
    told,
    /lantern {2}r1 {2}game {2}--seen [0-9a-f]{12} {2}not on the sheet, show these files first:\n.*game\.glb/,
  );
  assert.match(told, /lantern {2}r1 {2}concept {2}--seen [0-9a-f]{12}$/m);

  answer(at, "review", "approve", "lantern", "r1", "concept", "--seen", shown(at, "concept"), ...PROPS);
  answer(
    at,
    "review",
    "redo",
    "lantern",
    "--what",
    "model",
    "--comment",
    "wider",
    "--seen",
    shown(at, "game"),
    ...PROPS,
  );

  assert.deepEqual(reviews(at), ["concept approved", "game redo"]);
});

test("a decision on a step that was made again since it was shown is refused, whichever of its files changed", () => {
  for (const [step, file] of [
    ["concept", "picture.png"],
    ["game", "game.glb"],
    ["game", "report.json"],
  ] as const) {
    const at = pictureAndModel();
    const seen = shown(at, step);
    drawAgainInPlace(at, step, file);
    const { error } = refusal(at, "review", "approve", "lantern", "r1", step, "--seen", seen, ...PROPS);
    assert.match(error, /lantern was drawn again since it was shown/);
    assert.deepEqual(reviews(at), []);
  }
});

test("an agent that does not say what it showed is refused, with the command that shows it", () => {
  const at = pictureAndModel();
  const told = /needs --seen VALUE.*thurcast sheet asset lantern/;

  assert.match(refusal(at, "review", "approve", "lantern", "r1", "concept", ...PROPS).error, told);
  assert.match(refusal(at, "review", "approve", "lantern", "r1", "concept").error, told);
  assert.match(refusal(at, "review", "redo", "lantern", "--what", "model", "--comment", "x", ...PROPS).error, told);
  assert.match(refusal(designs(), "gate", "pick", "lantern", "r1", "2", ...PROPS).error, /sheet previews lantern/);
  assert.deepEqual(reviews(at), []);
});

test("a design is picked with the value of the sheet of previews, and refused once the round was drawn again", () => {
  const picked = designs();
  const seen = shown(picked, "preview", "previews");
  drawAgainInPlace(picked, "preview", "design-1.png");
  assert.match(refusal(picked, "gate", "pick", "lantern", "r1", "2", "--seen", seen, ...PROPS).error, /drawn again/);
});

test("a QA pass needs no value", () => {
  const at = made(stage("sheet", { gate: "qa", params: { files: ["sheet.png"] } }));
  answer(at, "review", "pass", "lantern", "r1", "sheet", ...PROPS);
  assert.deepEqual(reviews(at), ["sheet qa-passed"]);
});

test("the dry run of approve prints the same value for each item", () => {
  const at = pictureAndModel();
  const { approves } = answer<{ approves: { stage: string; seen: string }[] }>(at, "approve", "--all", "--dry-run");
  assert.deepEqual(
    approves.map(({ stage: step, seen }) => [step, seen]),
    [["game", shown(at, "game")]],
  );
});

test("files that are replaced between the first check and the write are refused at the write", async () => {
  const at = pictureAndModel();
  const config = configOf(at.world);
  const current = Object.values(readManifestJson(at.world, "lantern").rounds.r1?.stages.concept?.outputs ?? {});
  let reads = 0;
  const request = {
    asset: "lantern",
    round: "r1",
    stage: "concept",
    decision: "approved",
    get seen() {
      if (++reads === 1) drawAgainInPlace(at, "concept", "picture.png");
      return current.map((sha) => sha.slice(0, 12));
    },
  };
  await assert.rejects(stageReview(config, request), /drawn again since it was shown/);
  assert.deepEqual(reviews(at), []);
  assert.equal(reads, 2);
});

test("the commands for the seed and the try take the value too, and need none for the caller's own choice", () => {
  const at = made(
    stage("cutout", { gate: "owner", params: { files: ["seed-1.cutout.png", "seed-2.cutout.png"] } }),
    stage("winner", { gate: "owner", params: { files: ["scores.json"] } }),
  );
  const template = join(tempDir("template"), "batch-b.json");
  writeFileSync(template, "{}");
  const inATask = { ...at.world, env: { ...at.world.env, FLEET_TASK: "lantern-builder" } };
  const seed = [
    "gate-2",
    "approve",
    "lantern",
    "r1",
    template,
    "--seed",
    "1",
    "--comment",
    "clean",
    ...PROPS,
    "--words",
    "that one",
  ];
  const pick = [
    "winner",
    "approve",
    "lantern",
    "r1",
    "--try",
    "1",
    "--comment",
    "clean",
    ...PROPS,
    "--words",
    "that one",
  ];
  for (const command of [seed, pick]) {
    assert.match(cli(inATask, ...command, "--seen", "000000000000").stderr, /drawn again since it was shown/);
    assert.doesNotMatch(cli(inATask, ...command).stderr, /--seen/);
  }
});
