import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { approvalCount } from "../../core/src/adapters.ts";
import { readReviews } from "../../core/src/runner/plan.ts";
import { readNotes } from "../../core/src/runner/review-log.ts";
import {
  addBatch,
  batch,
  cli,
  makeWorld as makeAWorld,
  readManifestJson,
  stage,
  tempDir,
  type World,
} from "../../core/test/runner/support.ts";
import { answer, lines, refusal, type Side, snapshot } from "./command-support.ts";
import { configFileOf } from "./replaced-store.ts";

const WORDS = "yes, approve the lantern and the anvil";
const AS_SAID = ["--words", WORDS, "--session", "props"];

const CACHE = tempDir("approve-cache");

function makeWorld(): World {
  const world = makeAWorld();
  return { ...world, env: { ...world.env, XDG_CACHE_HOME: CACHE } };
}

type Listed = {
  listed: string;
  count: number;
  approves: { asset: string; version: number | null; what: string }[];
  needs_a_choice: { asset: string }[];
};
type Approved = {
  call: string;
  approved: { asset: string }[];
  left_out: { asset: string; reason: string }[];
};
type Undone = { withdrawn: { asset: string }[]; kept: { asset: string; reason: string }[] };

const concept = (files = ["picture.png"], seed = 1) => stage("concept", { gate: "owner", params: { files, seed } });

function draw(world: World, name: string, asset: string, stages: Parameters<typeof batch>[3], round = "r1") {
  const added = addBatch(world, batch(world, name, [asset], stages, { round }));
  assert.equal(added.code, 0, added.stderr);
}

function storeOfThree(): Side {
  const world = makeWorld();
  draw(world, "b1", "lantern", [concept()]);
  draw(world, "b2", "anvil", [stage("game", { gate: "owner", params: { files: ["game.glb"] } })]);
  draw(world, "b3", "kettle", [
    stage("preview", { gate: "owner", params: { files: ["design-1.png", "design-2.png"] } }),
  ]);
  cli(world, "run");
  return { world, config: configFileOf(world) };
}

const names = (items: { asset: string }[]) => items.map(({ asset }) => asset).toSorted();
const list = (at: Side, ...selection: string[]) => answer<Listed>(at, "approve", ...selection, "--dry-run");
const approve = (at: Side, id: string, ...selection: string[]) =>
  answer<Approved>(at, "approve", ...selection, "--listed", id, ...AS_SAID);
const stateOf = ({ world }: Side, asset: string, step: string) => {
  cli(world, "run");
  return readManifestJson(world, asset).rounds.r1?.stages[step]?.state;
};
const waiting = (at: Side) => names(answer<{ waiting: { asset: string }[] }>(at, "status").waiting);

test("the dry run lists what would be approved, leaves a choice of designs out, and writes nothing in the store", () => {
  const at = storeOfThree();
  const before = snapshot(at.world.store);

  const listed = list(at, "--all");

  assert.deepEqual(listed.approves.map(({ asset, version, what }) => [asset, version, what]).toSorted(), [
    ["anvil", 1, "model"],
    ["lantern", 1, "picture"],
  ]);
  assert.deepEqual([listed.count, names(listed.needs_a_choice)], [2, ["kettle"]]);
  assert.deepEqual(snapshot(at.world.store), before);
  assert.deepEqual(names(list(at, "--kind", "picture").approves), ["lantern"]);
  assert.deepEqual(names(list(at, "--kind", "model").approves), ["anvil"]);
  assert.deepEqual(names(list(at, "anvil").approves), ["anvil"]);
  const said = lines(at, "approve", "--all", "--dry-run");
  assert.match(said, /2 to approve/);
  assert.match(said, /kettle.*needs a choice/);
});

test("the call approves exactly the list, with the person's words, the session and one call id", () => {
  const at = storeOfThree();
  const { listed } = list(at, "--all");
  draw(at.world, "late", "crate", [concept()]);
  cli(at.world, "run");

  const done = approve(at, listed, "--all");

  assert.deepEqual(names(done.approved), ["anvil", "lantern"]);
  assert.deepEqual(done.left_out, [{ asset: "crate", reason: "made after the list" }]);
  assert.deepEqual(waiting(at), ["crate", "kettle"]);
  const entries = readReviews(at.world.store);
  assert.deepEqual(
    entries.map(({ call, words, by, decision }) => [call, words, by, decision]),
    entries.map(() => [done.call, WORDS, "owner, through session props", "approved"]),
  );
  assert.equal(entries.length, 2);
});

test("a result that was drawn again since the list is left out and named", () => {
  const at = storeOfThree();
  const { listed } = list(at, "--all");
  draw(at.world, "again", "lantern", [concept(["picture.png"], 2)], "r2");
  cli(at.world, "run");

  const done = approve(at, listed, "--all");

  assert.deepEqual(names(done.approved), ["anvil"]);
  assert.deepEqual(done.left_out, [{ asset: "lantern", reason: "drawn again since you saw it" }]);
});

test("a list is good for its own store and its own selection, and only once", () => {
  const at = storeOfThree();
  const { listed } = list(at, "--all");

  assert.match(refusal(at, "approve", "lantern", "--listed", listed, ...AS_SAID).error, /another selection/);
  assert.match(refusal(storeOfThree(), "approve", "--all", "--listed", listed, ...AS_SAID).error, /another store/);
  assert.match(refusal(at, "approve", "--all", "--listed", "0123456789ab", ...AS_SAID).error, /no list 0123456789ab/);
  assert.equal(readReviews(at.world.store).length, 0);
  approve(at, listed, "--all");
  assert.match(refusal(at, "approve", "--all", "--listed", listed, "--words", "all", "--session", "x").error, /used/);
  assert.equal(readReviews(at.world.store).length, 2);
});

test("a call without the list, the words or the session is refused in one line", () => {
  const at = storeOfThree();
  const { listed } = list(at, "--all");
  const refused = (...args: string[]) => {
    const { error } = refusal(at, "approve", ...args);
    assert.doesNotMatch(error, /\n/);
    return error;
  };

  assert.match(refused("--all", ...AS_SAID), /--dry-run/);
  assert.match(refused("--all", "--listed", listed, "--words", WORDS), /--session NAME/);
  assert.match(refused("--all", "--listed", listed, "--session", "props"), /--words/);
  assert.match(refused("--dry-run"), /names assets, --kind picture, --kind model or --all/);
  assert.match(refused("lantern", "--all", "--dry-run"), /names assets, --kind picture, --kind model or --all/);
  assert.match(refused("--kind", "prop", "--dry-run"), /names assets, --kind picture, --kind model or --all/);
  assert.match(refused("crate", "--dry-run"), /crate has nothing that waits/);
  assert.equal(readReviews(at.world.store).length, 0);
});

test("undo withdraws every approval of the call, keeps them on file, and the results wait again", () => {
  const at = storeOfThree();
  const { call } = approve(at, list(at, "--all").listed, "--all");
  assert.deepEqual([stateOf(at, "lantern", "concept"), approvalCount(at.world.store)], ["approved", 2]);

  const undone = answer<Undone>(at, "approve", "undo", call, "--session", "props");

  assert.deepEqual([names(undone.withdrawn), undone.kept], [["anvil", "lantern"], []]);
  assert.deepEqual([stateOf(at, "lantern", "concept"), approvalCount(at.world.store)], ["checked", 0]);
  assert.deepEqual(waiting(at), ["anvil", "kettle", "lantern"]);
  const kept = readNotes(at.world.store).map(({ words, withdrawn }) => [words, withdrawn?.by, withdrawn?.review.by]);
  const by = "owner, through session props";
  assert.deepEqual(kept, [
    [WORDS, by, by],
    [WORDS, by, by],
  ]);
  assert.match(refusal(at, "approve", "undo", call, "--session", "props").error, /withdrawn already/);
  assert.match(refusal(at, "approve", "undo", "nothing", "--session", "props").error, /no approval call nothing/);
});

test("an undo that stops between its two files is undone with its record, and nothing is lost", () => {
  const at = storeOfThree();
  const file = join(at.world.store, "_pipeline", "reviews.json");
  const { call } = approve(at, list(at, "--all").listed, "--all");
  const beforeTheUndo = readFileSync(file);
  answer<Undone>(at, "approve", "undo", call, "--session", "props");
  writeFileSync(file, beforeTheUndo);

  assert.deepEqual(waiting(at), ["anvil", "kettle", "lantern"]);
  assert.equal(
    readNotes(at.world.store).filter(({ withdrawn }) => withdrawn?.review.decision === "approved").length,
    2,
  );
  const finished = answer<Undone>(at, "approve", "undo", call, "--session", "props");
  assert.deepEqual(names(finished.withdrawn), ["anvil", "lantern"]);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).entries, []);
  const again = list(at, "lantern");
  approve(at, again.listed, "lantern");
  assert.deepEqual(waiting(at), ["anvil", "kettle"]);
  const { entries } = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(names(entries), ["lantern"]);
});

test("the reviews file keeps the fields that an older Thurcast reads, also after a chat approval", () => {
  const at = storeOfThree();
  approve(at, list(at, "--all").listed, "--all");
  const { entries } = JSON.parse(readFileSync(join(at.world.store, "_pipeline", "reviews.json"), "utf8"));
  const fields = ["asset", "at", "by", "comment", "decision", "outputs", "round", "stage"];
  for (const entry of entries) assert.deepEqual(Object.keys(entry).toSorted(), fields);
});

test("undo keeps an approval that something was made from, and says what", () => {
  const world = makeWorld();
  draw(world, "b1", "lantern", [
    concept(),
    stage("game", { gate: "owner", needs: ["concept"], params: { files: ["game.glb"] } }),
  ]);
  draw(world, "b2", "anvil", [concept()]);
  cli(world, "run");
  const at = { world, config: configFileOf(world) };
  const { call } = approve(at, list(at, "--all").listed, "--all");
  cli(world, "run");

  const undone = answer<Undone>(at, "approve", "undo", call, "--session", "props");

  assert.deepEqual(names(undone.withdrawn), ["anvil"]);
  assert.deepEqual(undone.kept, [{ asset: "lantern", reason: "game of Version 1 was made from it" }]);
  assert.equal(stateOf(at, "lantern", "concept"), "approved");
});
