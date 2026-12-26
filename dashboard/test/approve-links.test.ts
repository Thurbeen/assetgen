import assert from "node:assert/strict";
import { lstatSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  addBatch,
  batch,
  cli,
  makeWorld,
  readManifestJson,
  stage,
  tempDir,
  type World,
} from "../../core/test/runner/support.ts";
import { answer, type Side } from "./command-support.ts";
import { configFileOf } from "./replaced-store.ts";

const AS_SAID = ["--words", "yes, the lantern", "--session", "props"];
const REVIEWS = join("_pipeline", "reviews.json");
const GO_ON = join("_pipeline", "go-on.json");

function drawn(): Side {
  const world = makeWorld();
  const caches = { ...world, env: { ...world.env, XDG_CACHE_HOME: tempDir("link-cache") } } satisfies World;
  const concept = stage("concept", { gate: "owner", params: { files: ["picture.png"] } });
  assert.equal(addBatch(caches, batch(caches, "b1", ["lantern"], [concept])).code, 0);
  cli(caches, "run");
  return { world: caches, config: configFileOf(caches) };
}

const listed = (at: Side) => answer<{ listed: string }>(at, "approve", "--all", "--dry-run").listed;
const approve = (at: Side) => answer<{ call: string }>(at, "approve", "--all", "--listed", listed(at), ...AS_SAID).call;

function movedOut(at: Side, path: string): string {
  const outside = join(tempDir("outside"), "original");
  renameSync(join(at.world.store, path), outside);
  symlinkSync(outside, join(at.world.store, path));
  return outside;
}

const isALink = (at: Side, path: string) => lstatSync(join(at.world.store, path)).isSymbolicLink();

test("approve, undo and go-on replace a linked file, and leave the file it points at as it was", () => {
  const forGoOn = drawn();
  writeFileSync(join(forGoOn.world.store, GO_ON), JSON.stringify({ version: 1, entries: [] }));
  const goOns = movedOut(forGoOn, GO_ON);
  const goOnsBefore = readFileSync(goOns, "utf8");
  answer(forGoOn, "asset", "go-on", "lantern", ...AS_SAID);
  assert.deepEqual([readFileSync(goOns, "utf8"), isALink(forGoOn, GO_ON)], [goOnsBefore, false]);

  const at = drawn();
  writeFileSync(join(at.world.store, REVIEWS), JSON.stringify({ version: 2, entries: [] }));
  const empty = movedOut(at, REVIEWS);
  const emptyBefore = readFileSync(empty, "utf8");
  const call = approve(at);
  assert.deepEqual([readFileSync(empty, "utf8"), isALink(at, REVIEWS)], [emptyBefore, false]);

  const approved = movedOut(at, REVIEWS);
  const approvedBefore = readFileSync(approved, "utf8");
  answer(at, "approve", "undo", call, "--session", "props");
  assert.deepEqual([readFileSync(approved, "utf8"), isALink(at, REVIEWS)], [approvedBefore, false]);
});

test("an approval leaves a linked picture and its original as they are", () => {
  const at = drawn();
  const [picture = ""] = Object.keys(readManifestJson(at.world, "lantern").rounds.r1?.stages.concept?.outputs ?? {});
  const original = movedOut(at, join("lantern", picture));
  const before = readFileSync(original);

  approve(at);

  assert.deepEqual(readFileSync(original), before);
  assert.equal(isALink(at, join("lantern", picture)), true);
});
