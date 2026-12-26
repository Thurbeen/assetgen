import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readReviews } from "../../core/src/runner/plan.ts";
import { addBatch, batch, cli, makeWorld, readManifestJson, stage, tempDir } from "../../core/test/runner/support.ts";
import { answer, lines, refusal, shownNow, type Side, snapshot, thurcast } from "./command-support.ts";
import { PROFILE } from "../../core/test-klein/support.ts";
import { configFileOf } from "./replaced-store.ts";

const AS_SAID = ["--words", "yes to all of these", "--session", "props"];
const LAUNCH = join(import.meta.dirname, "..", "src", "launch.mjs");

type Item = { asset: string; stage: string; what: string; picture?: { stage: string } };
type Left = { asset: string; reason: string };
type Listed = { listed: string; count: number; approves: Item[]; needs_a_choice: Item[]; left_out: Left[] };
type Undone = { withdrawn: { asset: string }[]; kept: Left[]; still_wait: number };
type Approved = { call: string; approved: Item[]; left_out: Left[]; still_wait: number };

const concept = () => stage("concept", { gate: "owner", params: { files: ["picture.png"] } });
const game = (needs: string[] = []) => stage("game", { gate: "owner", needs, params: { files: ["game.glb"] } });

function storeWith(batches: [asset: string, ...stages: ReturnType<typeof stage>[]][]): Side {
  const made = makeWorld();
  const cache = tempDir("real-files-cache");
  const world = { ...made, env: { ...made.env, XDG_CACHE_HOME: cache } };
  batches.forEach(([asset, ...stages], index) => {
    const added = addBatch(
      world,
      batch(
        world,
        `b${index}`,
        [{ id: asset, kind: "prop", brief: { prompt: `One ${asset}`, seed: 7 }, params: {} }],
        stages,
      ),
    );
    assert.equal(added.code, 0, added.stderr);
  });
  cli(world, "run");
  return { world, config: configFileOf(world) };
}

const pictureFile = ({ world }: Side, asset: string) => join(world.store, asset, "concept", "r1", "picture.png");
const list = (at: Side, ...selection: string[]) => answer<Listed>(at, "approve", ...selection, "--dry-run");
const approve = (at: Side, id: string) => answer<Approved>(at, "approve", "--all", "--listed", id, ...AS_SAID);
const waiting = (at: Side) => answer<{ waiting: { asset: string }[] }>(at, "status").waiting.map(({ asset }) => asset);
const names = (items: { asset: string }[]) => items.map(({ asset }) => asset).toSorted();

test("a result whose file is missing asks nobody, and the list and the call leave it out by name", () => {
  const at = storeWith([
    ["lantern", concept()],
    ["anvil", concept()],
  ]);
  const before = list(at, "--all");
  rmSync(pictureFile(at, "lantern"));
  const left = [
    { asset: "lantern", reason: "its file was not found (no bulk folder given): lantern/concept/r1/picture.png" },
  ];

  const listed = list(at, "--all");
  assert.deepEqual([names(listed.approves), listed.count, listed.left_out], [["anvil"], 1, left]);
  assert.deepEqual(waiting(at), ["anvil"]);
  assert.match(lines(at, "asset", "versions", "lantern"), /file missing/);
  assert.match(
    lines(at, "status"),
    /1 result cannot be judged: its file is missing.*draw it again.*thurcast asset missing/,
  );
  const said = lines(at, "asset", "missing");
  assert.match(said, /lantern {2}Version 1 {2}lantern\/concept\/r1\/picture\.png/);
  assert.match(said, /thurcast review redo lantern r1 concept/);

  const done = approve(at, before.listed);
  assert.deepEqual([names(done.approved), done.left_out, done.still_wait], [["anvil"], left, 0]);
  assert.deepEqual(names(readReviews(at.world.store)), ["anvil"]);
});

test("a file that changed on disk is left out of the list and refused by a single approval", () => {
  const at = storeWith([["lantern", concept()]]);
  writeFileSync(pictureFile(at, "lantern"), "not what was made");

  const listed = list(at, "--all");
  assert.deepEqual(listed.approves, []);
  assert.match(listed.left_out[0]?.reason ?? "", /its file changed since it was made: lantern\/concept/);
  const shown = answer<{ seen: { seen: string }[] }>(at, "sheet", "asset", "lantern").seen[0]?.seen ?? "";
  const one = refusal(at, "review", "approve", "lantern", "r1", "concept", "--seen", shown, "--session", "props");
  assert.match(one.error, /its file changed since it was made/);
  assert.deepEqual(readReviews(at.world.store), []);
});

test("the answer says how many still wait, by the count that status gives", () => {
  const at = storeWith([
    ["lantern", concept()],
    ["anvil", concept()],
  ]);
  const { listed } = answer<Listed>(at, "approve", "lantern", "--dry-run");
  const done = answer<Approved>(at, "approve", "lantern", "--listed", listed, ...AS_SAID);
  assert.deepEqual([done.still_wait, waiting(at).length], [1, 1]);
  const undone = answer<Undone>(at, "approve", "undo", done.call, "--session", "props");
  assert.deepEqual([undone.still_wait, waiting(at).length], [2, 2]);
});

test("two calls at once keep every approval that they report", async () => {
  const assets = Array.from({ length: 12 }, (_, index) => `crate-${index}`);
  const at = storeWith(assets.map((asset) => [asset, concept()]));
  const halves = [assets.slice(0, 6), assets.slice(6)];
  const calls = halves.map((half) => [...half, "--listed", list(at, ...half).listed, ...AS_SAID]);

  await Promise.all(
    calls.map(
      (args) =>
        new Promise<void>((ended, failed) => {
          const child = spawn(process.execPath, [LAUNCH, "--config", at.config, "approve", ...args], {
            env: at.world.env,
            stdio: "ignore",
          });
          child.on("close", (code) => (code === 0 ? ended() : failed(new Error(`exit ${code}`))));
        }),
    ),
  );

  assert.deepEqual(names(readReviews(at.world.store)), assets.toSorted());
});

test("a list whose file was edited is refused", () => {
  const at = storeWith([
    ["lantern", concept()],
    ["anvil", concept()],
  ]);
  const { listed } = list(at, "--all");
  const folder = join(at.world.env.XDG_CACHE_HOME ?? "", "thurcast", "approve-lists");
  const [file = ""] = readdirSync(folder);
  const kept = JSON.parse(readFileSync(join(folder, file), "utf8"));
  writeFileSync(join(folder, file), JSON.stringify({ ...kept, approves: kept.approves.slice(1) }));

  assert.match(refusal(at, "approve", "--all", "--listed", listed, ...AS_SAID).error, /was changed/);
});

const pictureOfModel = (at: Side) =>
  Object.values(readManifestJson(at.world, "lantern").rounds).flatMap(
    ({ stages }) => stages.game?.metrics?.made_from_picture ?? [],
  );

test("a picture and a model made from it are one item, by its file or else by their version and order", () => {
  const sameFile = storeWith([["lantern", concept(), game(["concept"])]]);
  answer(sameFile, "asset", "go-on", "lantern", ...AS_SAID);
  cli(sameFile.world, "run");
  const inItsVersion = storeWith([
    ["lantern", concept()],
    ["lantern", game()],
  ]);
  for (const at of [sameFile, inItsVersion]) {
    assert.deepEqual(waiting(at), ["lantern"]);
    assert.equal(list(at, "--all").approves[0]?.picture?.stage, "concept");
    assert.deepEqual(pictureOfModel(at), [{ round: "r1", stage: "concept" }]);
  }
});

test("a picture drawn after the model, or with a design to pick, is a question of its own", () => {
  const drawnLater = storeWith([
    ["lantern", concept()],
    ["lantern", game()],
    ["lantern", stage("concept", { gate: "owner", params: { files: ["drawn-later.png"] } })],
  ]);
  assert.deepEqual(waiting(drawnLater), ["lantern", "lantern"]);
  assert.deepEqual(pictureOfModel(drawnLater), [{ round: "r1", stage: "concept" }]);

  const preview = stage("preview", { gate: "owner", params: { files: ["design-1.png", "design-2.png"] } });
  const { needs_a_choice, approves } = list(storeWith([["kettle", preview, game()]]), "--all");
  assert.deepEqual([names(needs_a_choice), approves.map(({ what }) => what)], [["kettle"], ["model"]]);
});

test("the list says that a model settles the picture it was made from", () => {
  const at = storeWith([["lantern", concept(), game(["concept"])]]);
  answer(at, "asset", "go-on", "lantern", ...AS_SAID);
  cli(at.world, "run");
  assert.equal(list(at, "--all").approves[0]?.picture?.stage, "concept");
  assert.match(lines(at, "approve", "--all", "--dry-run"), /lantern {2}model of Version 1 and its picture/);
});

test("undo is refused whole when a later decision of the person stands", () => {
  const at = storeWith([["lantern", concept()]]);
  const { call } = approve(at, list(at, "--all").listed);
  const { seen } = answer<{ seen: { seen: string }[] }>(at, "sheet", "asset", "lantern");
  const redo = ["review", "redo", "lantern", "r1", "concept", "--comment", "wider", "--session", "props"];
  answer(at, ...redo, "--seen", seen[0]?.seen ?? "");

  const before = readReviews(at.world.store);
  const { error } = refusal(at, "approve", "undo", call, "--session", "props");
  assert.match(error, /lantern has a later decision than the approval call/);
  assert.deepEqual(readReviews(at.world.store), before);
});

test("a Fleet Task is named in the record, also when the call names a session", () => {
  const at = storeWith([["lantern", concept()]]);
  const inATask = { ...at, world: { ...at.world, env: { ...at.world.env, FLEET_TASK: "lantern-builder" } } };
  approve(inATask, list(at, "--all").listed);
  assert.equal(readReviews(at.world.store)[0]?.by, "owner, through Fleet Task lantern-builder, session props");
});

test("a lost picture waits again once its file is back, and can be drawn again", () => {
  const at = storeWith([["lantern", concept()]]);
  const bytes = readFileSync(pictureFile(at, "lantern"));
  rmSync(pictureFile(at, "lantern"));
  assert.deepEqual(waiting(at), []);
  writeFileSync(pictureFile(at, "lantern"), bytes);
  assert.deepEqual(waiting(at), ["lantern"]);

  rmSync(pictureFile(at, "lantern"));
  answer(at, "review", "redo", "lantern", "r1", "concept", "--comment", "its file is missing", "--session", "props");
  cli(at.world, "run");
  assert.deepEqual(waiting(at), ["lantern"]);
  assert.deepEqual(answer<{ missing: unknown[] }>(at, "asset", "missing").missing, []);
});

test("a file that changed on disk can be sent back, and is made again", () => {
  const at = storeWith([["lantern", concept()]]);
  writeFileSync(pictureFile(at, "lantern"), "not what was made");
  const redo = ["review", "redo", "lantern", "r1", "concept", "--comment", "draw it again", "--session", "props"];
  answer(at, ...redo, ...shownNow(at, "lantern", "concept"));
  cli(at.world, "run");
  assert.deepEqual(Object.keys(readManifestJson(at.world, "lantern").rounds), ["r1", "r1-2"]);
});

test("an old redo that a lost file made void starts no work by itself", () => {
  const at = storeWith([["lantern", concept()]]);
  const redo = ["review", "redo", "lantern", "r1", "concept", "--comment", "wider", "--session", "props"];
  answer(at, ...redo, ...shownNow(at, "lantern", "concept"));
  rmSync(pictureFile(at, "lantern"));
  cli(at.world, "run");
  assert.deepEqual(Object.keys(readManifestJson(at.world, "lantern").rounds), ["r1"]);
  assert.match(lines(at, "asset", "missing"), /lantern {2}Version 1/);
});

test("a model without a picture has a value too, so its redo can be recorded after its approval", () => {
  const at = storeWith([["lantern", game()]]);
  approve(at, list(at, "--all").listed);
  const redo = ["review", "redo", "lantern", "--what", "model", "--comment", "wider", "--session", "props"];
  answer(at, ...redo, ...shownNow(at, "lantern", "game"));
  assert.match(lines(at, "sheet", "asset", "lantern"), /no picture.*lantern\/game\/r1\/game\.glb/s);
});

test("a design can be picked while the file of another design is gone", () => {
  const files = ["design-1.png", "design-2.png"];
  const at = storeWith([["kettle", stage("preview", { gate: "owner", params: { files } })]]);
  rmSync(join(at.world.store, "kettle", "preview", "r1", "design-1.png"));
  assert.deepEqual(names(list(at, "--all").needs_a_choice), ["kettle"]);
  const config = JSON.parse(readFileSync(at.config, "utf8"));
  const project = join(tempDir("project"), "project.json");
  writeFileSync(project, JSON.stringify(PROFILE));
  config.projects[0].project_config = project;
  writeFileSync(at.config, JSON.stringify(config));
  const pick = ["gate", "pick", "kettle", "r1", "2", "--session", "props"];
  answer(at, ...pick, ...shownNow(at, "kettle", "preview", "previews"));
  assert.equal(readReviews(at.world.store).length, 1);
});

test("a store that cannot be locked is refused in one line", () => {
  const at = storeWith([["lantern", concept()]]);
  const { listed } = list(at, "--all");
  const lock = join(at.world.store, "_pipeline", ".reviews.lock");
  mkdirSync(lock);
  const { error } = refusal(at, "approve", "--all", "--listed", listed, ...AS_SAID);
  assert.match(error, /the reviews of this store cannot be locked: .*nothing changed/);
});

const drawnLater = () => stage("final", { gate: "owner", params: { files: ["drawn-later.png"] } });
const addedLater = (at: Side, name: string, ...stages: ReturnType<typeof stage>[]) => {
  assert.equal(addBatch(at.world, batch(at.world, name, ["lantern"], stages)).code, 0);
  cli(at.world, "run");
};

test("a picture drawn after the list still asks once the model of its version is approved", () => {
  const at = storeWith([["lantern", concept(), game()]]);
  const { listed } = list(at, "--all");
  addedLater(at, "later", drawnLater());
  const { approved, left_out } = approve(at, listed);
  assert.deepEqual(
    approved.map(({ stage: step }) => step),
    ["game"],
  );
  assert.deepEqual(left_out, [{ asset: "lantern", reason: "made after the list" }]);
  const left = answer<{ waiting: { stage: string }[] }>(at, "status").waiting.map(({ stage: step }) => step);
  assert.deepEqual(left, ["final"]);
});

test("two batches that hold the same steps ask, and are listed, once", () => {
  const at = storeWith([
    ["lantern", concept(), game()],
    ["lantern", concept(), game()],
  ]);
  const { count, approves } = list(at, "--all");
  assert.deepEqual([count, approves.map(({ picture }) => picture?.stage)], [1, ["concept"]]);
});

test("a model is left out when its picture changed after the list, and the next list says so", () => {
  const at = storeWith([["lantern", concept(), game()]]);
  const { listed } = list(at, "--all");
  writeFileSync(pictureFile(at, "lantern"), "another picture");
  assert.deepEqual(approve(at, listed).approved, []);
  assert.match(lines(at, "approve", "--all", "--dry-run"), /and its picture \(its file changed since it was made/);
});

test("two batches that give one step different gates list it once", () => {
  const onlyChecked = stage("concept", { gate: "checks", params: { files: ["picture.png"] } });
  const at = storeWith([
    ["lantern", concept()],
    ["lantern", onlyChecked, game()],
  ]);
  const { count, approves } = list(at, "--all");
  assert.deepEqual([count, approves.map(({ picture }) => picture?.stage)], [1, ["concept"]]);
});

test("the list says which open design choice the approval of a model ends", () => {
  const preview = stage("preview", { gate: "owner", params: { files: ["design-1.png", "design-2.png"] } });
  const at = storeWith([["lantern", preview, game()]]);
  assert.match(
    lines(at, "approve", "--kind", "model", "--dry-run"),
    /lantern {2}model of Version 1, and settles preview of r1 undecided/,
  );
});

const designs = () => stage("preview", { gate: "owner", params: { files: ["design-1.png", "design-2.png"] } });
const reviewsFile = ({ world }: Side) => join(world.store, "_pipeline", "reviews.json");
const recorded = (at: Side): { asset: string; decision: string }[] =>
  JSON.parse(readFileSync(reviewsFile(at), "utf8")).entries;
const undo = (at: Side, call: string) => answer<Undone>(at, "approve", "undo", call, "--session", "props");

test("an undo that stopped between its two files is finished also when one approval of the call stays", () => {
  const at = storeWith([
    ["lantern", concept(), game(["concept"])],
    ["anvil", concept()],
  ]);
  const { call } = approve(at, list(at, "--all").listed);
  cli(at.world, "run");
  const before = readFileSync(reviewsFile(at));
  undo(at, call);
  writeFileSync(reviewsFile(at), before);
  const { withdrawn, kept } = undo(at, call);
  assert.deepEqual([names(withdrawn), names(kept)], [["anvil"], ["lantern"]]);
  assert.deepEqual(names(recorded(at)), ["lantern"]);
});

test("an undo finishes one of another call without claiming it", () => {
  const at = storeWith([
    ["lantern", concept()],
    ["anvil", concept()],
  ]);
  const [first, second] = ["lantern", "anvil"].map((asset) => {
    const { listed } = list(at, asset);
    return answer<Approved>(at, "approve", asset, "--listed", listed, ...AS_SAID).call;
  }) as [string, string];
  undo(at, first);
  const before = readFileSync(reviewsFile(at));
  undo(at, second);
  writeFileSync(reviewsFile(at), before);
  assert.match(refusal(at, "approve", "undo", first, "--session", "props").error, /was withdrawn already/);
  assert.deepEqual(recorded(at), []);
});

test("the list is bound to the files of the choice that a model would settle", () => {
  const at = storeWith([["lantern", designs(), game()]]);
  const { listed } = list(at, "--all");
  appendFileSync(join(at.world.store, "lantern", "preview", "r1", "design-1.png"), "other");
  const { approved, left_out } = approve(at, listed);
  assert.deepEqual([approved, names(left_out)], [[], ["lantern"]]);
});

test("a list still holds when the person has since decided the choice it would settle", () => {
  const at = storeWith([["lantern", designs(), game()]]);
  const { listed } = list(at, "--all");
  const seen = shownNow(at, "lantern", "preview", "previews");
  answer(at, "review", "redo", "lantern", "r1", "preview", "--comment", "wider", ...seen);
  assert.deepEqual(names(approve(at, listed).approved), ["lantern"]);
});

test("the list names a picture without its file that the approval of a model settles", () => {
  const at = storeWith([["lantern", concept(), game()]]);
  rmSync(pictureFile(at, "lantern"));
  assert.match(
    lines(at, "approve", "--kind", "model", "--dry-run"),
    /model of Version 1, and settles concept of r1 \(its file was not found.*\) undecided/,
  );
});

test("a call that approved nothing names no undo", () => {
  const at = storeWith([["lantern", concept()]]);
  const { listed } = list(at, "--all");
  appendFileSync(pictureFile(at, "lantern"), "other");
  const said = lines(at, "approve", "--all", "--listed", listed, ...AS_SAID);
  assert.match(said, /0 approved/);
  assert.doesNotMatch(said, /undo/);
});

test("an approval and its undo leave the store as it was, but for the notes and an empty lock file", () => {
  const at = storeWith([
    ["lantern", concept()],
    ["anvil", concept()],
    ["kettle", concept(), game()],
  ]);
  answer(at, "review", "approve", "anvil", "r1", "concept", ...shownNow(at, "anvil", "concept"));
  const withoutNotes = () =>
    Object.fromEntries(
      Object.entries(snapshot(at.world.store)).filter(([path]) => !path.endsWith("review-notes.json")),
    );
  const before = withoutNotes();
  const { call } = approve(at, list(at, "--all").listed);
  assert.equal(statSync(join(at.world.store, "_pipeline", ".reviews.lock")).size, 0);
  undo(at, call);
  assert.deepEqual(withoutNotes(), before);
});

test("a long call tells how far it is, and records all of it at one time", () => {
  const assets = Array.from({ length: 30 }, (_, index) => `lantern-${index + 1}`);
  const made = makeWorld();
  const world = { ...made, env: { ...made.env, XDG_CACHE_HOME: tempDir("long-call-cache") } };
  assert.equal(addBatch(world, batch(world, "many", assets, [concept()])).code, 0);
  cli(world, "run");
  const at = { world, config: configFileOf(world) };
  const { listed } = list(at, "--all");
  const done = thurcast(at, "--json", "approve", "--all", "--listed", listed, ...AS_SAID);
  assert.match(done.stderr, /30 results, this can take minutes/);
  assert.match(done.stderr, /25 of 30/);
  assert.equal((JSON.parse(done.stdout) as Approved).approved.length, 30);
  assert.equal(new Set(readReviews(world.store).map((entry) => entry.at)).size, 1);
});

test("a model listed with its picture is approved when the picture was approved by itself meanwhile", () => {
  const at = storeWith([["lantern", concept(), game()]]);
  const { listed } = list(at, "--all");
  answer(at, "review", "approve", "lantern", "r1", "concept", ...shownNow(at, "lantern", "concept"));
  assert.deepEqual(names(approve(at, listed).approved), ["lantern"]);
});
