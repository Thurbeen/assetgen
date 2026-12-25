import assert from "node:assert/strict";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { queueRerun, queueStageOnly } from "../../src/runner/local.ts";
import type { Batch, QueueEntry } from "../../src/runner/schema.ts";
import { batchTitles, regenerateTitle } from "../../src/runner/titles.ts";
import { addBatch, batch, cli, makeWorld, readManifestJson, stage } from "./support.ts";

const world = makeWorld();
const shapeAndReduce = [stage("shape"), stage("reduce", { needs: ["shape"] })];
const many = Array.from({ length: 28 }, (_, at) => `asset-${at}`);

const entry = (name: string, spec: Partial<Batch>, day = "2026-12-14"): QueueEntry => ({
  version: 2,
  state: "queued",
  added_at: `${day}T10:00:00.000Z`,
  batch: { ...batch(world, name, ["lantern"], [stage("picture")]), ...spec },
});
const titles = (...entries: QueueEntry[]) => [...batchTitles(entries).values()];

test("a title says the steps and the assets in plain words", () => {
  const pictures = batch(world, "b1", many, [stage("picture")]);
  const shapes = batch(world, "b2", ["lantern"], shapeAndReduce);
  const pair = batch(world, "b3", ["lantern", "anvil"], [stage("low_poly-mesh")]);
  assert.deepEqual(titles(entry("b1", pictures), entry("b2", shapes), entry("b3", pair)), [
    "Picture for 28 assets",
    "Shape, Reduce for lantern",
    "Low poly mesh for lantern and anvil",
  ]);
});

test("equal titles are told apart by the date, then by a number", () => {
  const later = "2026-12-15";
  assert.deepEqual(
    titles(entry("a", {}), entry("b", {}), entry("c", {}, later), entry("d", {}, later), entry("e", { title: "Mine" })),
    [
      "Picture for lantern",
      "Picture for lantern, 14 Dec",
      "Picture for lantern, 15 Dec",
      "Picture for lantern, 15 Dec (2)",
      "Mine",
    ],
  );
});

test("a title is never the name of another batch, whichever came first", () => {
  assert.deepEqual(titles(entry("props-1", {}), entry("props-2", { title: "props-1" }, "2026-12-15")), [
    "Picture for lantern",
    "props-1, 15 Dec",
  ]);
  assert.deepEqual(titles(entry("props-2", { title: "props-1" }), entry("props-1", {})), [
    "props-1, 14 Dec",
    "Picture for lantern",
  ]);
  assert.deepEqual(titles(entry("props-1", { title: "props-1" })), ["props-1"]);
});

test("the core command takes a batch by the title that its queue prints", () => {
  const at = makeWorld();
  addBatch(at, batch(at, "b1", ["lantern"], [stage("picture")]));
  assert.match(cli(at, "queue").stdout, /^Picture for lantern {2}queued/m);
  for (const command of [["stop", "--reason", "later"], ["resume"], ["run"]]) {
    const done = cli(at, ...command, "--batch", "Picture for lantern");
    assert.equal(done.code, 0, `${command[0]}: ${done.stderr}`);
  }
  assert.equal(readManifestJson(at, "lantern").rounds.r1?.stages.picture?.state, "checked");
});

test("a folder that is no runner store is named first, also when a batch in it cannot be read", () => {
  const at = makeWorld();
  addBatch(at, batch(at, "b1", ["lantern"], [stage("picture")]));
  writeFileSync(join(at.store, "_pipeline", "queue", "zz.json"), "{");
  rmSync(join(at.store, "_pipeline", "store.json"));
  for (const command of [["run"], ["stop", "--reason", "later"]])
    assert.match(cli(at, ...command, "--batch", "b1").stderr, /is not a runner store/);
});

test("a batch that runs one step alone or again is titled by that step, not by the title of its source", () => {
  const at = makeWorld();
  addBatch(at, batch(at, "b1", ["lantern"], shapeAndReduce, { title: "First try", stop_after: "shape" }));
  cli(at, "run");
  const { queued: alone } = queueStageOnly(at.store, { asset: "lantern", stage: "reduce" }, undefined);
  cli(at, "run", "--batch", alone.batch.name);
  const { queued: again } = queueRerun(at.store, { asset: "lantern", stage: "reduce", params: { seed: 2 } }, undefined);
  const named = batchTitles([alone, again]);
  assert.equal(named.get(alone.batch.name), "Reduce for lantern");
  assert.match(named.get(again.batch.name) ?? "", /^Reduce for lantern, /);
});

test("a title changes no job key and names no file", () => {
  const [plain, titled] = [undefined, "Lanterns, second try"].map((title) => {
    const at = makeWorld();
    addBatch(at, batch(at, "b1", ["lantern"], [stage("picture")], title ? { title } : {}));
    assert.equal(cli(at, "run").code, 0);
    assert.deepEqual(readdirSync(join(at.store, "_pipeline", "queue")), ["b1.json"]);
    const kept = JSON.parse(readFileSync(join(at.store, "_pipeline", "queue", "b1.json"), "utf8")) as QueueEntry;
    assert.equal(kept.batch.title, title);
    return readManifestJson(at, "lantern").rounds.r1?.stages.picture?.job_key;
  });
  assert.ok(plain);
  assert.equal(plain, titled);
});

test("a new version is titled by its assets and what was wrong, on one short line", () => {
  assert.equal(regenerateTitle(["lantern", "anvil"], " too\n dark "), "Lantern and anvil: too dark");
  assert.equal(regenerateTitle(many, "flat"), "28 assets: flat");
  const long = regenerateTitle(["lantern"], "dark ".repeat(100));
  assert.ok(long.length <= 120 && long.endsWith("…"), long);
});
