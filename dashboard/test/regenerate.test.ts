import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { lock, runnerLockName } from "../../core/src/runner/lock.ts";
import { batch, stage } from "../../core/test/runner/support.ts";
import { answer, emptyProject, fileOf, lines, refusal, snapshot, shownNow } from "./command-support.ts";
import {
  type StageRecord,
  PROMPT,
  PICTURE,
  SHAPE,
  twoSteps,
  made,
  manifestOf,
  roundsOf,
  recordOf,
  doing,
  only,
  queuedIn,
  regenerate,
  compared,
} from "./regenerate-support.ts";

describe("regenerate a whole asset", () => {
  test("one changed prompt gives a new version made with every other recorded setting, and the old one stays", () => {
    const at = made();
    const before = snapshot(join(at.world.store, "lantern"));
    const rounds = JSON.stringify(manifestOf(at).rounds.r1);

    const done = regenerate(at, "lantern", "--comment", "the handle is too thick", "--set", "picture.prompt+=, thin");
    const planned = only(done.assets);
    assert.deepEqual([planned.version, planned.from_version], [2, 1]);
    assert.deepEqual(doing(planned), [
      ["picture", "runs"],
      ["shape", "runs"],
    ]);
    assert.deepEqual(planned.steps[0]?.changes[0]?.new, `${PROMPT}, thin`);
    assert.equal(only(done.batches).state, "done");

    assert.deepEqual(recordOf(at, 2, "picture").params, { ...PICTURE, prompt: `${PROMPT}, thin` });
    assert.deepEqual(recordOf(at, 2, "shape").params, SHAPE);
    assert.notDeepEqual(recordOf(at, 2, "shape").inputs, recordOf(at, 1, "shape").inputs);
    assert.ok(roundsOf(at, 2).every(({ comment }) => comment === "the handle is too thick"));

    const { "manifest.json": _written, ...files } = before;
    const after = snapshot(join(at.world.store, "lantern"));
    for (const [file, bytes] of Object.entries(files)) assert.equal(after[file], bytes, file);
    assert.equal(JSON.stringify(manifestOf(at).rounds.r1), rounds);

    const { a, b, steps } = compared(at);
    assert.deepEqual([a.version, b.version, b.comment], [1, 2, "the handle is too thick"]);
    assert.deepEqual(
      steps[0]?.changed.settings.map(({ text }) => text),
      ["prompt + “lantern, thin” − “lantern”"],
    );
    assert.deepEqual([steps[1]?.step, steps[1]?.same_settings, steps[1]?.same_record], ["shape", true, false]);
    assert.ok(!existsSync(join(at.world.store, "_pipeline", "reviews.json")), "nothing is decided");
  });

  test("--from keeps the steps before it and draws no picture again", () => {
    const at = made();
    const done = regenerate(at, "lantern", "--comment", "too coarse", "--from", "Shape", "--set", "shape.seed=9");
    assert.deepEqual(doing(only(done.assets)), [
      ["picture", "kept"],
      ["shape", "runs"],
    ]);
    assert.ok(roundsOf(at, 2).every(({ stages }) => !stages.picture));
    assert.deepEqual(recordOf(at, 2, "shape").inputs, recordOf(at, 1, "shape").inputs);
    assert.deepEqual(
      compared(at).steps.map(({ step, same_record }) => [step, same_record]),
      [
        ["picture", true],
        ["shape", false],
      ],
    );
    assert.match(
      refusal(at, "asset", "regenerate", "lantern", "--comment", "x", "--from", "shape", "--set", "picture.seed=5")
        .error,
      /picture is kept/i,
    );
  });

  test("a new version started from an older one says which one it came from", () => {
    const at = made();
    regenerate(at, "lantern", "--comment", "rounder", "--set", "shape.resolution=1024");
    regenerate(at, "lantern", "--comment", "back to the first", "--version", "1", "--set", "picture.seed=8");
    const { versions } = answer<{ versions: { version: number; started_from: number | null }[] }>(
      at,
      "asset",
      "steps",
      "lantern",
    );
    assert.deepEqual(
      versions.map(({ version, started_from }) => [version, started_from]),
      [
        [1, null],
        [2, 1],
        [3, 1],
      ],
    );
    assert.equal(recordOf(at, 3, "shape").params.resolution, 1536);
  });

  test("--new-seed changes each recorded seed to the smallest one not used yet, and nothing else", () => {
    const at = made();
    regenerate(at, "lantern", "--comment", "another try", "--new-seed");
    assert.deepEqual(recordOf(at, 2, "picture").params, { ...PICTURE, seed: 2 });
    assert.deepEqual(recordOf(at, 2, "shape").params, { ...SHAPE, seed: 1 });
    regenerate(at, "lantern", "--comment", "one more", "--new-seed");
    assert.deepEqual([recordOf(at, 3, "picture").params.seed, recordOf(at, 3, "shape").params.seed], [3, 2]);
  });

  test("a setting inside a list is reached by its place", () => {
    const draws = [{ output: "front.png", prompt: PROMPT, seed: 7 }];
    const at = made(["lantern"], [stage("picture", { params: { draws, seed: 7, draws_from: ["draws"] } })]);
    regenerate(at, "lantern", "--comment", "thinner", "--set", "picture.draws.0.prompt+=, thin", "--new-seed");
    assert.deepEqual(recordOf(at, 2, "picture").params.draws, [
      { output: "front.png", prompt: `${PROMPT}, thin`, seed: 1 },
    ]);
    assert.equal(recordOf(at, 2, "picture").params.seed, 1);
  });

  test("what cannot be meant is refused with what the version has, and nothing is queued", () => {
    const at = made();
    const refused = (...args: string[]) => refusal(at, "asset", "regenerate", ...args).error;
    const said = ["--comment", "x"];
    assert.match(refused("lantern", ...said), /nothing would differ from Version 1.*--set.*--new-seed/);
    assert.match(refused("lantern", "--new-seed"), /--comment/);
    assert.match(refused("lantern", ...said, "--set", "bake.size=2"), /no step.*bake.*picture, shape/);
    assert.match(refused("lantern", ...said, "--set", "picture.size=2"), /no setting size.*prompt, seed/);
    assert.match(refused("lantern", ...said, "--set", "shape.seed+=x"), /seed.*not a text/);
    assert.match(refused("lantern", ...said, "--from", "bake", "--new-seed"), /no step bake.*picture, shape/);
    assert.match(refused("lantern", ...said, "--version", "7", "--new-seed"), /no Version 7/);
    assert.match(refused("anvil", ...said, "--new-seed"), /anvil/);
    assert.match(refused(...said, "--new-seed"), /ASSET/);
    assert.equal(queuedIn(at).length, 1);
  });

  test("two assets with one comment share a title and each gets a new version", () => {
    const at = made(["lantern", "oil-lamp"]);
    const done = regenerate(at, "lantern", "oil-lamp", "--comment", "the glass looks flat", "--new-seed");
    assert.match(done.title, /lantern and oil-lamp.*the glass looks flat/i);
    assert.equal(only(done.batches).title, done.title);
    for (const asset of ["lantern", "oil-lamp"]) assert.equal(recordOf(at, 2, "shape", asset).params.seed, 1);
  });

  test("assets with other steps go in a batch each, under the same title", () => {
    const at = made(["lantern"]);
    answer(at, "batch", "add", fileOf("two.json", batch(at.world, "props-2", ["anvil"], twoSteps().slice(0, 1))));
    answer(at, "batch", "run", "props-2");
    const done = regenerate(at, "lantern", "anvil", "--comment", "flat", "--new-seed");
    assert.equal(done.batches.length, 2);
    assert.ok(done.batches.every(({ title }) => title.startsWith(done.title)));
    assert.deepEqual([roundsOf(at, 2).length, roundsOf(at, 2, "anvil").length], [1, 1]);
  });

  test("--dry-run and --text say the plan, and a dry run queues nothing", () => {
    const at = made();
    const args = ["asset", "regenerate", "lantern", "--comment", "x", "--set", "picture.seed=5"];
    const said = lines(at, ...args, "--dry-run");
    assert.match(said, /^lantern → Version 2, from Version 1$/m);
    assert.match(said, /^ {2}Picture {2}runs again {2}seed: 1 → 5$/m);
    assert.match(said, /^ {2}Shape {2}runs again {2}same settings$/m);
    assert.match(said, /^Nothing is approved: every result waits for its review\.$/m);
    assert.equal(queuedIn(at).length, 1);
  });

  test("while a run works on the store the batch waits, with the command that starts it", async () => {
    const at = made();
    const runner = await lock(runnerLockName(at.world.store), "a test");
    try {
      const { state, next, batch: name } = only(regenerate(at, "lantern", "--comment", "x", "--new-seed").batches);
      assert.equal(state, "queued");
      assert.equal(next, `thurcast batch run ${name}`);
    } finally {
      await runner.release();
    }
  });

  test("a gate of the person stops the new version, whatever was approved before", () => {
    const at = emptyProject();
    const gated = [stage("picture", { params: PICTURE, gate: "owner" }), ...twoSteps().slice(1)];
    answer(at, "batch", "add", fileOf("one.json", batch(at.world, "props-1", ["lantern"], gated)));
    answer(at, "batch", "run", "props-1");
    answer(at, "review", "approve", "lantern", "r1", "picture", ...shownNow(at, "lantern", "picture"));
    answer(at, "batch", "run", "props-1");
    const reviews = readFileSync(join(at.world.store, "_pipeline", "reviews.json"), "utf8");
    const done = regenerate(at, "lantern", "--comment", "x", "--new-seed");
    assert.match(only(done.batches).state, /waiting/);
    assert.equal(recordOf(at, 2, "picture").state, "checked");
    assert.ok(roundsOf(at, 2).every(({ stages }) => !stages.shape));
    assert.equal(readFileSync(join(at.world.store, "_pipeline", "reviews.json"), "utf8"), reviews);
  });

  test("a step that got its picture as a pinned file of an earlier batch gets the new picture under the same name", () => {
    const at = made(["lantern"], twoSteps().slice(0, 1));
    const [file = "", sha256 = ""] = Object.entries(
      (recordOf(at, 1, "picture") as StageRecord & { outputs: Record<string, string> }).outputs,
    )[0] as [string, string];
    const spec = { id: "lantern", kind: "prop", params: {}, inputs: { shape: { "front.txt": { file, sha256 } } } };
    const alone = [stage("shape", { params: SHAPE })];
    answer(at, "batch", "add", fileOf("two.json", batch(at.world, "props-2", [spec], alone, { round: "r2" })));
    answer(at, "batch", "run", "props-2");
    regenerate(at, "lantern", "--comment", "x", "--set", "picture.seed=2");
    const { inputs } = recordOf(at, 2, "shape");
    assert.deepEqual(Object.keys(inputs), ["front.txt"]);
    assert.notEqual(inputs["front.txt"], sha256);
  });

  test("a step whose batch left the queue is named, and the steps after it wait for it", () => {
    const at = made(["lantern"], [...twoSteps(), stage("bake", { needs: ["shape"], params: { seed: 3 } })]);
    const manifest = manifestOf(at);
    for (const record of Object.values(manifest.rounds.r1?.stages ?? {}))
      if ("resolution" in record.params) Object.assign(record, { tool: { name: "gone", version: "9" } });
    writeFileSync(join(at.world.store, "lantern", "manifest.json"), JSON.stringify(manifest));
    const [, shape, bake] = only(regenerate(at, "lantern", "--comment", "x", "--new-seed", "--dry-run").assets).steps;
    assert.equal(shape?.does, "cannot");
    assert.match(shape?.reason ?? "", /no longer in the queue/);
    assert.deepEqual([bake?.does, bake?.reason, bake?.changes], ["waits", "waits for Shape", []]);
    const sets = ["--set", "picture.seed=5", "--set", "bake.seed=6"];
    const lost = refusal(at, "asset", "regenerate", "lantern", "--comment", "x", ...sets).error;
    assert.match(lost, /Bake does not run again \(waits for Shape\): it takes no change/);
    assert.equal(queuedIn(at).length, 1);
  });

  test("a step run with a tool of the agent's own is repeated by its label, with its settings as typed", () => {
    const at = made();
    const source = `const fs = require("node:fs"); fs.writeFileSync(process.argv[1] + "/mesh.txt", process.env.THURCAST_SET_triangles)`;
    const name = "Reduce to 6 000 triangles";
    const flags = ["--tool", "mesh-reduce@0.3.1", "--from", "shape", "--set", "triangles=6000"];
    answer(at, "step", "run", "lantern", name, ...flags, "--", process.execPath, "-e", source, "{out}");
    const said = lines(at, "asset", "regenerate", "lantern", "--comment", "lighter", "--set", `${name}.triangles=3000`);
    assert.match(said, /^ {2}Reduce to 6 000 triangles {2}runs again {2}triangles: 6000 → 3000$/m);
    assert.match(said, /^ {2}Shape {2}kept {2}nothing changes in it$/m);
    assert.equal(recordOf(at, 2, "reduce-to-6-000-triangles").params.triangles, 3000);
  });
});
