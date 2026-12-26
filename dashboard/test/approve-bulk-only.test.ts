import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { addBatch, batch, cli, makeWorld, stage, tempDir } from "../../core/test/runner/support.ts";
import { useBulkRoot } from "../../core/src/bulk.ts";
import { stepsReport } from "../../core/src/steps.ts";
import { PROFILE } from "../../core/test-klein/support.ts";
import { answer, fileOf, lines, shownNow } from "./command-support.ts";

type Waiting = { waiting: { asset: string; stage: string }[] };
type Listed = { listed: string; count: number; approves: { asset: string }[] };

test("a result whose files are only in the machine's bulk folder asks, is shown and is approved", () => {
  const world = makeWorld();
  const bulkRoot = tempDir("bulk-root");
  const bulk = join(bulkRoot, "demo");
  const env = { ...world.env, XDG_CACHE_HOME: tempDir("bulk-cache") };
  const game = stage("game", { gate: "owner", params: { files: ["game.glb"] } });
  assert.equal(addBatch(world, batch(world, "b1", ["anvil", "lantern"], [game])).code, 0);
  assert.equal(cli({ ...world, env: { ...env, BULK_ROOT: bulk } }, "run").code, 0);
  const config = fileOf("dashboard.json", {
    bulk_root: bulkRoot,
    projects: [{ id: "demo", name: "Demo", store: world.store }],
  });
  const at = { world: { ...world, env }, config };
  const made = (root: string, asset: string) => join(root, asset, "game", "r1", "game.glb");
  assert.deepEqual([existsSync(made(bulk, "anvil")), existsSync(made(world.store, "anvil"))], [true, false]);

  const waiting = () => answer<Waiting>(at, "status").waiting.map(({ asset }) => asset);
  assert.deepEqual(waiting(), ["anvil", "lantern"]);

  const reportWithItsBulk = () => {
    useBulkRoot(world.store, bulk);
    return stepsReport(world.store);
  };
  const gateOf = (asset: string) =>
    reportWithItsBulk()
      .assets.filter(({ id }) => id === asset)
      .flatMap(({ runs }) => runs.flatMap(({ steps }) => steps))
      .find(({ kind }) => kind === "gate")?.detail ?? "";
  const away = `${made(bulk, "lantern")}.away`;
  renameSync(made(bulk, "lantern"), away);
  assert.deepEqual(waiting(), ["anvil"]);
  assert.match(lines(at, "asset", "missing"), /lantern\/game\/r1\/game\.glb/);
  assert.match(gateOf("lantern"), /file missing: not found$/);
  renameSync(away, made(bulk, "lantern"));
  assert.deepEqual(waiting(), ["anvil", "lantern"]);

  const { listed, count } = answer<Listed>(at, "approve", "--all", "--dry-run");
  assert.equal(count, 2);
  writeFileSync(made(bulk, "lantern"), `${readFileSync(made(bulk, "lantern"), "utf8")} again`);
  const said = ["--all", "--listed", listed, "--words", "yes, both", "--session", "props"];
  const { approved, left_out } = answer<{ approved: { asset: string }[]; left_out: { asset: string }[] }>(
    at,
    "approve",
    ...said,
  );
  assert.deepEqual([approved.map(({ asset }) => asset), left_out.map(({ asset }) => asset)], [["anvil"], ["lantern"]]);
  assert.ok(!waiting().includes("anvil"));
  assert.doesNotMatch(gateOf("anvil"), /void/);
});

test("the list says how many pictures an approval copies into the project folder, and undo removes the copies", () => {
  const world = makeWorld();
  const bulk = join(tempDir("bulk-copies"), "demo");
  const env = { ...world.env, XDG_CACHE_HOME: tempDir("bulk-copies-cache") };
  const concept = stage("concept", { gate: "owner", params: { files: ["picture.png"] } });
  const game = stage("game", { gate: "owner", params: { files: ["game.glb"] } });
  assert.equal(addBatch(world, batch(world, "pictures", ["anvil", "lantern"], [concept])).code, 0);
  assert.equal(addBatch(world, batch(world, "models", ["kettle"], [game])).code, 0);
  assert.equal(cli({ ...world, env: { ...env, BULK_ROOT: bulk } }, "run").code, 0);
  const projects = [{ id: "demo", name: "Demo", store: world.store, bulk }];
  const at = { world: { ...world, env }, config: fileOf("dashboard.json", { projects }) };
  const picture = (root: string, asset: string) => join(root, asset, "concept", "r1", "picture.png");
  const bytes = ["anvil", "lantern"].reduce((sum, asset) => sum + readFileSync(picture(bulk, asset)).length, 0);

  const { listed, keeps } = answer<Listed & { keeps: { files: number; bytes: number } }>(
    at,
    "approve",
    "--all",
    "--dry-run",
  );
  assert.deepEqual(keeps, { files: 2, bytes });
  assert.match(lines(at, "approve", "--all", "--dry-run"), /copies 2 pictures \(.*B\) into the project folder/);
  const said = ["--words", "yes", "--session", "props"];
  const { call } = answer<{ call: string }>(at, "approve", "--all", "--listed", listed, ...said);
  assert.ok(existsSync(picture(world.store, "anvil")));
  const { notes } = JSON.parse(readFileSync(join(world.store, "_pipeline", "review-notes.json"), "utf8"));
  assert.deepEqual(notes.map(({ asset, copied }: { asset: string; copied?: string[] }) => [asset, copied]).toSorted(), [
    ["anvil", ["anvil/concept/r1/picture.png"]],
    ["kettle", undefined],
    ["lantern", ["lantern/concept/r1/picture.png"]],
  ]);
  assert.match(
    lines(at, "approve", "undo", call, "--session", "props"),
    /2 copied pictures removed from the project folder; the bulk folder keeps them/,
  );
  for (const asset of ["anvil", "lantern"])
    assert.deepEqual(
      [world.store, bulk].map((root) => existsSync(picture(root, asset))),
      [false, true],
    );
});

test("a picture that cannot be copied is named, and the approval of every result is answered with its call", () => {
  const world = makeWorld();
  const bulk = join(tempDir("bulk-in-the-way"), "demo");
  const env = { ...world.env, XDG_CACHE_HOME: tempDir("bulk-in-the-way-cache") };
  const concept = stage("concept", { gate: "owner", params: { files: ["picture.png"] } });
  assert.equal(addBatch(world, batch(world, "pictures", ["anvil", "kettle", "lantern"], [concept])).code, 0);
  assert.equal(cli({ ...world, env: { ...env, BULK_ROOT: bulk } }, "run").code, 0);
  const projects = [{ id: "demo", name: "Demo", store: world.store, bulk }];
  const at = { world: { ...world, env }, config: fileOf("dashboard.json", { projects }) };
  const { listed } = answer<Listed>(at, "approve", "--all", "--dry-run");
  mkdirSync(join(world.store, "kettle", "concept"), { recursive: true });
  writeFileSync(join(world.store, "kettle", "concept", "r1"), "in the way");

  const said = ["--all", "--listed", listed, "--words", "yes", "--session", "props"];
  const done = answer<{ approved: unknown[]; call: string; not_copied: { asset: string }[] }>(at, "approve", ...said);
  assert.deepEqual([done.approved.length, done.call], [3, listed]);
  assert.deepEqual(
    done.not_copied.map(({ asset }) => asset),
    ["kettle"],
  );
  assert.ok(existsSync(join(world.store, "lantern", "concept", "r1", "picture.png")));
});

test("a pick names the design that was not copied into the project folder", () => {
  const bulk = join(tempDir("pick-bulk"), "demo");
  const made = makeWorld();
  const world = { ...made, env: { ...made.env, XDG_CACHE_HOME: tempDir("pick-cache"), BULK_ROOT: bulk } };
  const project = {
    id: "demo",
    name: "Demo",
    store: world.store,
    bulk,
    project_config: fileOf("project.json", PROFILE),
  };
  const at = { world, config: fileOf("dashboard.json", { projects: [project] }) };
  const preview = stage("preview", { gate: "owner", params: { files: ["design-1.png", "design-2.png"] } });
  const kettle = { id: "kettle", kind: "hero", brief: { prompt: "One kettle", seed: 7 }, params: {} };
  assert.equal(addBatch(world, batch(world, "previews", [kettle], [preview])).code, 0);
  assert.equal(cli(world, "run").code, 0);
  writeFileSync(join(bulk, "kettle/preview/r1/design-1.png"), "changed");
  const shown = shownNow(at, "kettle", "preview", "previews");
  const said = lines(at, "gate", "pick", "kettle", "r1", "2", ...shown, "--session", "props");
  assert.match(said, /not every picture was copied into the project folder: .*design-1\.png changed/);
  assert.ok(existsSync(join(world.store, "kettle/preview/r1/design-2.png")));
});
