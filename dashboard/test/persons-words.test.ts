import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readNotes } from "../../core/src/runner/review-log.ts";
import { readReviews } from "../../core/src/runner/plan.ts";
import { recordReview } from "../../core/src/runner/reviews.ts";
import { addBatch, batch, cli, makeWorld, stage, tempDir } from "../../core/test/runner/support.ts";
import type { StepsReport } from "../../core/src/steps.ts";
import { answer, refusal, shownNow, type Side } from "./command-support.ts";
import { documentOf, DOCUMENT, keep, lineOf } from "./asset-current-support.ts";
import { configFileOf, configOf } from "./replaced-store.ts";
import { designPick, stageReview } from "../src/steps.ts";
import { readStated } from "../src/stated.ts";

const WORDS = "the lantern is good";
const SESSION = ["--session", "props"];
const SAID = ["--words", WORDS, ...SESSION];
const THROUGH = "owner, through Fleet Task lantern-builder, session props";

function made(...stages: Parameters<typeof batch>[3]): Side {
  const world = makeWorld();
  const env = { ...world.env, XDG_CACHE_HOME: tempDir("words-cache"), FLEET_TASK: "lantern-builder" };
  const at = { ...world, env };
  assert.equal(addBatch(at, batch(at, "b1", ["lantern"], stages)).code, 0);
  cli(at, "run");
  return { world: at, config: configFileOf(at) };
}

const picture = () => made(stage("concept", { gate: "owner", params: { files: ["picture.png"] } }));
const designs = () => made(stage("preview", { gate: "owner", params: { files: ["design-1.png", "design-2.png"] } }));
const recorded = ({ world }: Side) => readReviews(world.store).map(({ stage: step, by, words }) => [step, by, words]);

function refusedWithoutBoth(at: Side, ...command: string[]) {
  const [noun, verb] = command;
  assert.match(refusal(at, ...command).error, new RegExp(`^${noun} ${verb} needs --session NAME.*nothing changed$`));
  assert.match(
    refusal(at, ...command, ...SESSION).error,
    new RegExp(`^${noun} ${verb} needs --words .*nothing changed$`),
  );
}

for (const [decision, extra] of [
  ["approve", []],
  ["redo", ["--comment", "wider"]],
] as const)
  test(`a Fleet Task records review ${decision} only with the session and the words of the person`, () => {
    const at = picture();
    const seen = shownNow(at, "lantern", "concept");
    const command = ["review", decision, "lantern", "r1", "concept", ...extra, ...seen];
    refusedWithoutBoth(at, ...command);
    assert.deepEqual(recorded(at), []);
    answer(at, ...command, ...SAID);
    assert.deepEqual(recorded(at), [["concept", THROUGH, WORDS]]);
  });

for (const decision of ["pick", "repick", "restore"])
  test(`a Fleet Task records gate ${decision} only with the session and the words of the person`, () => {
    const at = designs();
    const command = ["gate", decision, "lantern", "r1", "2", ...shownNow(at, "lantern", "preview", "previews")];
    refusedWithoutBoth(at, ...command);
    assert.deepEqual(recorded(at), []);
  });

test("a Fleet Task approves a list and goes on only with the session and the words of the person", () => {
  const at = picture();
  const { listed } = answer<{ listed: string }>(at, "approve", "lantern", "--dry-run");
  for (const command of [
    ["approve", "lantern", "--listed", listed],
    ["asset", "go-on", "lantern"],
  ]) {
    assert.match(refusal(at, ...command).error, /needs --session NAME/);
    assert.match(refusal(at, ...command, ...SESSION).error, /needs --words/);
  }
  assert.deepEqual(recorded(at), []);
  assert.equal(existsSync(join(at.world.store, "_pipeline", "go-on.json")), false);
});

test("a step that is neither the picture nor the 3D result stays the Task's own choice, unless the person said it", () => {
  const own = made(stage("masks", { gate: "owner", params: { files: ["mask.json"] } }));
  answer(own, "review", "approve", "lantern", "r1", "masks", "--comment", "clean edges");
  assert.deepEqual(recorded(own), [["masks", "Fleet Task lantern-builder", undefined]]);
  const said = made(stage("masks", { gate: "owner", params: { files: ["mask.json"] } }));
  answer(said, "review", "approve", "lantern", "r1", "masks", ...shownNow(said, "lantern", "masks"), ...SAID);
  assert.deepEqual(recorded(said), [["masks", THROUGH, WORDS]]);
});

test("a Fleet Task keeps a version as current with the words of the person, and the version before reads the store", () => {
  const at = picture();
  refusedWithoutBoth(at, "asset", "current", "lantern", "1");
  assert.equal(existsSync(join(at.world.store, DOCUMENT)), false);
  answer(at, "asset", "current", "lantern", "1", ...SAID);
  const { kept_at: _, ...kept } = documentOf(at).assets.lantern ?? {};
  assert.deepEqual(kept, { version: 1, kept_by: THROUGH, was: 1 });
  assert.deepEqual(
    readStated(at.world.store).map(({ at: _at, ...stated }) => stated),
    [{ by: THROUGH, decision: "asset current", named: ["lantern"], words: WORDS }],
  );
});

test("a Fleet Task takes an approval back only with the words of the person", () => {
  const at = picture();
  const { listed } = answer<{ listed: string }>(at, "approve", "lantern", "--dry-run");
  answer(at, "approve", "lantern", "--listed", listed, ...SAID);
  refusedWithoutBoth(at, "approve", "undo", listed);
  assert.equal(recorded(at).length, 1);
  answer(at, "approve", "undo", listed, "--words", "no, wait", ...SESSION);
  assert.deepEqual(recorded(at), []);
  assert.equal(readNotes(at.world.store)[0]?.withdrawn?.by, THROUGH);
  assert.deepEqual(
    readStated(at.world.store).map(({ decision, named, words }) => [decision, named, words]),
    [["approve undo", ["lantern"], "no, wait"]],
  );
});

test("a decision from before reads words not recorded and stays valid, and a new one shows its words", () => {
  const at = picture();
  const old = { asset: "lantern", round: "r1", stage: "concept", decision: "approved", comment: "" } as const;
  recordReview(at.world.store, { ...old, by: "owner, through Fleet Task lamp-task" });
  answer(at, "review", "approve", "lantern", "r1", "concept", ...shownNow(at, "lantern", "concept"), ...SAID);
  recordReview(at.world.store, { ...old, by: "owner" });
  const { assets } = answer<StepsReport>(at, "run", "list");
  const decisions = assets.flatMap(({ runs }) => runs.flatMap(({ steps }) => steps.flatMap((step) => step.decisions)));
  const said = decisions.filter(({ by }) => by.startsWith("owner")).map((each) => each.said);
  assert.deepEqual(said, ["words not recorded", `“${WORDS}”`, undefined]);
  assert.equal(JSON.parse(readFileSync(join(at.world.store, "_pipeline", "reviews.json"), "utf8")).entries.length, 3);
});

test("outside a Fleet Task a session alone still keeps a version, as before", () => {
  const at = picture();
  const { FLEET_TASK: _, ...env } = at.world.env;
  const chat = { ...at, world: { ...at.world, env } } as Side;
  keep(chat, 1);
  assert.equal(documentOf(chat).assets.lantern?.session, "lamp-chat");
  assert.equal(lineOf(chat).current, 1);
});

test("a version a person keeps by typing it in a terminal is recorded as the owner's, with no agent named", () => {
  const at = picture();
  const { FLEET_TASK: _, ...env } = at.world.env;
  const cliFile = join(import.meta.dirname, "..", "src", "launch.mjs");
  const command = `'${process.execPath}' '${cliFile}' asset current lantern 1 --config '${at.config}'`;
  const typed = spawnSync("script", ["-qec", command, "/dev/null"], {
    env: { ...env, PATH: process.env.PATH },
    encoding: "utf8",
    input: "",
  });
  assert.equal(typed.status, 0, typed.stdout);
  assert.equal(documentOf(at).assets.lantern?.kept_by, "owner");
});

test("the routes refuse a decision of the person from a Fleet Task, and keep its own choice between the two", async () => {
  const task = "Fleet Task lamp-task";
  const at = picture();
  const asked = { asset: "lantern", round: "r1", stage: "concept", comment: "wider" };
  for (const decision of ["approved", "redo"])
    await assert.rejects(stageReview(configOf(at.world), { ...asked, decision }, task), /--session.*nothing changed/);
  assert.deepEqual(recorded(at), []);
  const drawn = designs();
  const project = configOf(drawn.world);
  await assert.rejects(
    designPick(project, { asset: "lantern", round: "r1", design: 1 }, task),
    /--session.*nothing changed/,
  );
  assert.deepEqual(recorded(drawn), []);
  const between = made(stage("masks", { gate: "owner", params: { files: ["mask.json"] } }));
  await stageReview(configOf(between.world), { ...asked, stage: "masks", decision: "approved" }, task);
  assert.deepEqual(recorded(between), [["masks", task, undefined]]);
});

test("a kept version answers as stored when its words cannot be written, and says so", () => {
  const at = picture();
  const file = join(at.world.store, "_pipeline", "stated-decisions.jsonl");
  writeFileSync(file, "");
  chmodSync(file, 0o444);
  const kept = answer<{ changed: boolean; words_not_recorded?: string }>(
    at,
    "asset",
    "current",
    "lantern",
    "1",
    ...SAID,
  );
  chmodSync(file, 0o644);
  assert.equal(kept.changed, true);
  assert.match(kept.words_not_recorded ?? "", /EACCES/);
});
