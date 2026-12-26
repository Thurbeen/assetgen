import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { addBatch, batch, cli, makeWorld, stage, tempDir } from "../../core/test/runner/support.ts";
import { readReviews } from "../../core/src/runner/review-log.ts";
import { answer, type Side, shownNow, thurcast } from "./command-support.ts";
import { configFileOf } from "./replaced-store.ts";

const AS_SAID = ["--words", "yes, these", "--session", "props"];
const LOST = /not recorded: another program wrote .* at the same moment/;

const writerWithoutALock = (file: string) => `
  import fs from "node:fs";
  import { syncBuiltinESMExports } from "node:module";
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    const isTheFile = String(to).endsWith(${JSON.stringify(file)});
    const before = isTheFile && fs.existsSync(to) ? fs.readFileSync(to) : undefined;
    rename(from, to);
    if (isTheFile && before) fs.writeFileSync(to, before);
    else if (isTheFile) fs.rmSync(to);
  };
  syncBuiltinESMExports();
`;

function whileAnotherOverwrites({ world, config }: Side, file: string): Side {
  const code = `data:text/javascript,${encodeURIComponent(writerWithoutALock(file))}`;
  return { config, world: { ...world, env: { ...world.env, NODE_OPTIONS: `--import=${code}` } } };
}

function drawn(): Side {
  const made = makeWorld();
  const world = { ...made, env: { ...made.env, XDG_CACHE_HOME: tempDir("read-back-cache") } };
  const concept = stage("concept", { gate: "owner", params: { files: ["picture.png"] } });
  assert.equal(addBatch(world, batch(world, "b1", ["anvil", "lantern"], [concept])).code, 0);
  cli(world, "run");
  return { world, config: configFileOf(world) };
}

const reviewsOf = ({ world }: Side) => readReviews(world.store).map(({ asset }) => asset);
const listOf = (at: Side) => answer<{ listed: string }>(at, "approve", "--all", "--dry-run").listed;

type Reported = { approved?: unknown[]; withdrawn?: unknown[]; entries?: unknown[]; not_recorded: { asset: string }[] };
const reported = (at: Side, ...args: string[]) => {
  const { code, stdout } = thurcast(at, "--json", ...args);
  const { approved, withdrawn, entries, not_recorded } = JSON.parse(stdout) as Reported;
  return [code, approved ?? withdrawn ?? entries, not_recorded.map(({ asset }) => asset)];
};

test("one approval that another program overwrites is refused as not recorded", () => {
  const at = drawn();
  const command = ["review", "approve", "anvil", "r1", "concept", ...shownNow(at, "anvil", "concept")];
  const done = thurcast(whileAnotherOverwrites(at, "reviews.json"), ...command);
  assert.equal(done.code, 1);
  assert.match(done.stderr, LOST);
  assert.deepEqual(reviewsOf(at), []);
});

test("a call for several names each approval that was overwritten, and approves none of them", () => {
  const at = drawn();
  const overwritten = whileAnotherOverwrites(at, "reviews.json");
  const listed = listOf(at);
  assert.deepEqual(reported(overwritten, "approve", "--all", "--listed", listed, ...AS_SAID), [
    1,
    [],
    ["anvil", "lantern"],
  ]);
  assert.deepEqual(reviewsOf(at), []);
});

test("an approval whose words were overwritten is not reported as approved", () => {
  const at = drawn();
  const listed = listOf(at);
  const overwritten = whileAnotherOverwrites(at, "review-notes.json");
  const [code, approved] = reported(overwritten, "approve", "--all", "--listed", listed, ...AS_SAID);
  assert.deepEqual([code, approved], [1, []]);
});

for (const file of ["reviews.json", "review-notes.json"])
  test(`an undo is not reported as done when ${file} was overwritten`, () => {
    const at = drawn();
    answer(at, "approve", "--all", "--listed", listOf(at), ...AS_SAID);
    const { call } = readReviews(at.world.store)[0] ?? {};
    const undo = ["approve", "undo", call ?? "", "--session", "props"];
    assert.deepEqual(reported(whileAnotherOverwrites(at, file), ...undo), [1, [], ["anvil", "lantern"]]);
    assert.deepEqual(reported(at, ...undo), [0, [{ asset: "anvil" }, { asset: "lantern" }], []]);
  });

test("a go-on that was overwritten is not reported as recorded", () => {
  const at = drawn();
  const goOn = ["asset", "go-on", "anvil", "lantern", ...AS_SAID];
  const overwritten = whileAnotherOverwrites(at, join("_pipeline", "go-on.json"));
  assert.deepEqual(reported(overwritten, ...goOn), [1, [], ["anvil", "lantern"]]);
});
