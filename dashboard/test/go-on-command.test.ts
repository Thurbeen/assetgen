import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { addBatch, batch, cli, makeWorld, readManifestJson, stage } from "../../core/test/runner/support.ts";
import { answer, lines, refusal, shownNow, type Side, snapshot } from "./command-support.ts";
import { configFileOf } from "./replaced-store.ts";

const WORDS = "go on with these, I will look at the pictures later";
const AS_SAID = ["--words", WORDS, "--session", "props"];

type GoneOn = { entries: { asset: string; round: string; stage: string; words: string; by: string }[] };

function drawn(...kinds: [asset: string, kind: string][]): Side {
  const world = makeWorld();
  const assets = kinds.map(([id, kind]) => ({ id, kind, params: {} }));
  const added = addBatch(
    world,
    batch(world, "b1", assets, [
      stage("concept", { gate: "owner", params: { files: ["picture.png"] } }),
      stage("game", { gate: "owner", needs: ["concept"], params: { files: ["game.glb"] } }),
    ]),
  );
  assert.equal(added.code, 0, added.stderr);
  cli(world, "run");
  return { world, config: configFileOf(world) };
}

const stagesOf = ({ world }: Side, asset: string) =>
  Object.entries(readManifestJson(world, asset).rounds.r1?.stages ?? {}).map(([name, { state }]) => `${name} ${state}`);

test("the person's words let the 3D steps of the named assets run, and approve nothing", () => {
  const at = drawn(["lantern", "prop"], ["anvil", "tool"]);

  const { entries } = answer<GoneOn>(at, "asset", "go-on", "lantern", ...AS_SAID);
  cli(at.world, "run");

  assert.deepEqual(
    entries.map(({ asset, stage: at, words, by }) => [asset, at, words, by]),
    [["lantern", "concept", WORDS, "owner, through session props"]],
  );
  assert.deepEqual(stagesOf(at, "lantern"), ["concept checked", "game checked"]);
  assert.deepEqual(stagesOf(at, "anvil"), ["concept checked"]);
  assert.equal(existsSync(join(at.world.store, "_pipeline", "reviews.json")), false);
});

test("a kind names every asset of that kind whose picture waits", () => {
  const at = drawn(["lantern", "prop"], ["anvil", "tool"], ["kettle", "prop"]);

  const said = lines(at, "asset", "go-on", "--kind", "prop", ...AS_SAID);

  assert.match(said, /lantern/);
  assert.match(said, /kettle/);
  assert.doesNotMatch(said, /anvil/);
  assert.match(said, /nothing is approved/);
});

test("a call that does not say who decided, or what they said, is refused and changes nothing", () => {
  const at = drawn(["lantern", "prop"]);
  const before = snapshot(at.world.store);

  assert.match(refusal(at, "asset", "go-on", "lantern", "--words", WORDS).error, /--session NAME/);
  assert.match(refusal(at, "asset", "go-on", "lantern", "--session", "props").error, /--words/);
  assert.match(refusal(at, "asset", "go-on", "lantern", "--words", " ", "--session", "props").error, /--words/);
  assert.match(refusal(at, "asset", "go-on", ...AS_SAID).error, /names assets, or --kind/);
  assert.match(refusal(at, "asset", "go-on", "lantern", "--kind", "prop", ...AS_SAID).error, /names assets, or --kind/);
  assert.match(refusal(at, "asset", "go-on", "crate", ...AS_SAID).error, /no picture of crate waits/);
  assert.deepEqual(snapshot(at.world.store), before);
});

test("a picture and the model made from it wait as one item, which any of the three answers settles", () => {
  const waiting = (at: Side) =>
    answer<{ waiting: { asset: string; stage: string }[] }>(at, "status").waiting.map(({ stage }) => stage);
  const bothMade = () => {
    const at = drawn(["lantern", "prop"]);
    answer(at, "asset", "go-on", "lantern", ...AS_SAID);
    cli(at.world, "run");
    return at;
  };

  const approved = bothMade();
  assert.deepEqual(waiting(approved), ["game"]);
  answer(
    approved,
    "review",
    "approve",
    "lantern",
    "r1",
    "game",
    ...shownNow(approved, "lantern", "game"),
    "--session",
    "props",
  );
  assert.deepEqual(waiting(approved), []);

  const model = bothMade();
  const redoOf = (at: Side, what: string, stage: string) =>
    answer<{ stage: string }>(
      at,
      ...["review", "redo", "lantern", "--what", what, ...shownNow(at, "lantern", stage), "--comment", "wider"],
      ...["--session", "props"],
    );
  redoOf(model, "model", "game");
  cli(model.world, "run");
  assert.deepEqual(stagesOf(model, "lantern")[0], "concept checked");

  const picture = bothMade();
  assert.equal(redoOf(picture, "picture", "concept").stage, "concept");
});
