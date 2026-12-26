import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, describe, test } from "node:test";
import { pathsOf } from "../src/paths.ts";
import type { Pipeline } from "../src/pipeline.ts";
import { HELD_FOR_RELEASE, queueOnHold } from "../src/runner/hold.ts";
import { stepsReport } from "../src/steps.ts";
import { addBatch, batch, cli, makeWorld, readManifestJson, review, stage, type World } from "./runner/support.ts";

const add = (world: World, ...[name, assets, stages, more]: [string, string[], ReturnType<typeof stage>[], object?]) =>
  assert.equal(addBatch(world, batch(world, name, assets, stages, more)).code, 0);

const RECIPE: Pipeline = {
  stages: [
    { id: "draw", label: "Draw the pictures", kind: "run", steps: ["draw", "cut"] },
    { id: "look", label: "Look at them", kind: "gate", steps: ["draw"], decides: "owner" },
    { id: "model", label: "Make the model", kind: "run", steps: ["mesh"] },
  ],
};

const UNRELATED: Pipeline = { stages: [{ id: "other", label: "Something else", kind: "run", steps: ["weave"] }] };

const noJobs = { queued: 0, running: 0, "waiting-for-you": 0, blocked: 0, done: 0, failed: 0 };

describe("batches that share a step name are one path", () => {
  let world: World;
  const report = () => stepsReport(world.store);

  before(() => {
    world = makeWorld();
    for (const n of [1, 2, 3, 4, 5, 6])
      add(world, `final-${n}`, [`lantern-${n}`], [stage("final", { gate: "owner", params: { files: ["a.png"] } })]);
    assert.equal(cli(world, "run", "--batch", "final-1").code, 0);
    add(world, "polish", ["kettle"], [stage("polish")]);
  });

  test("six final batches make one path, and a batch of another step makes its own", () => {
    const { paths } = pathsOf(report());
    assert.deepEqual(
      paths.map(({ id, label, batches }) => [id, label, batches.length]),
      [
        ["final", "final", 6],
        ["polish", "polish", 1],
      ],
    );
  });

  test("the counts are the jobs of the step, and each batch has its standing word", () => {
    const [final] = pathsOf(report()).paths;
    assert.deepEqual(final?.steps, [
      {
        name: "final",
        needs: [],
        counts: { ...noJobs, "waiting-for-you": 1, queued: 5 },
        gate: "owner",
        where: ["local"],
        ran: true,
        shown: [
          { asset: "lantern-1", batch: "final-1", state: "waiting-for-you" },
          { asset: "lantern-2", batch: "final-2", state: "queued" },
          { asset: "lantern-3", batch: "final-3", state: "queued" },
        ],
        blocked: [],
      },
    ]);
    assert.deepEqual(
      final?.batches.map(({ name, standing, done, total }) => [name, standing, done, total]),
      [["final-1", "waiting for you", 1, 1], ...[2, 3, 4, 5, 6].map((n) => [`final-${n}`, "ready to start", 0, 1])],
    );
  });

  test("a path asks the person when a step has an owner gate, and nobody when it has only checks", () => {
    assert.deepEqual(
      pathsOf(report()).paths.map(({ approval }) => approval),
      ["by you", "none asked"],
    );
  });

  test("the answers count what waits and name the batch that comes first", () => {
    assert.deepEqual(pathsOf(report()).answers, {
      running: { jobs: 0, places: [] },
      waitingForYou: 1,
      failed: 0,
      next: { batch: "final-1", standing: "waiting for you" },
      finished: { assets: 0, shown: [] },
      blocked: 0,
      cost: { spent: 0, ceiling: null },
    });
  });
});

describe("the assets of a step and those that finished their path", () => {
  let world: World;

  before(() => {
    world = makeWorld();
    const crates = ["ash", "birch", "cedar", "elm"];
    const stages = [stage("fold", { params: { files: ["a.png"] } }), stage("crease", { needs: ["fold"] })];
    add(world, "crates", crates, stages);
    const broken = { id: "fir", kind: "prop", params: { fold: { fail: "a hole" } } };
    assert.equal(addBatch(world, batch(world, "broken", [broken], stages)).code, 0);
    cli(world, "run");
  });

  test("a step shows three assets, what needs someone first, and only the last step of a path finishes an asset", () => {
    const { paths, answers } = pathsOf(stepsReport(world.store));
    const [fold, crease] = paths[0]?.steps ?? [];
    const named = (shown: { asset: string; state: string }[] = []) => shown.map(({ asset, state }) => [asset, state]);
    assert.deepEqual(named(fold?.shown), [
      ["fir", "failed"],
      ["ash", "done"],
      ["birch", "done"],
    ]);
    assert.deepEqual(named(crease?.shown), [
      ["fir", "blocked"],
      ["ash", "done"],
      ["birch", "done"],
    ]);
    assert.equal(answers.finished.assets, 4);
    assert.deepEqual(named(answers.finished.shown), [
      ["ash", "done"],
      ["birch", "done"],
      ["cedar", "done"],
    ]);
    assert.equal(answers.blocked, 1);
  });

  test("where a path branches, the end of each branch finishes an asset that has nothing left on another", () => {
    const branched = makeWorld();
    const branch = (name: string) => stage(name, { needs: ["fold"] });
    add(branched, "bowls", ["bowl"], [stage("fold"), branch("sand")]);
    add(branched, "crates", ["crate"], [stage("fold"), branch("paint")]);
    const broken = { id: "chest", kind: "prop", params: { paint: { fail: "a hole" } } };
    const both = batch(branched, "chests", [broken], [stage("fold"), branch("sand"), branch("paint")]);
    assert.equal(addBatch(branched, both).code, 0);
    cli(branched, "run");
    const { finished } = pathsOf(stepsReport(branched.store)).answers;
    assert.deepEqual(finished.shown.map(({ asset }) => asset).sort(), ["bowl", "crate"]);
    assert.equal(finished.assets, 2);
  });

  test("a failed or blocked step says why, and a step that waits for nothing does not", () => {
    const [path] = pathsOf(stepsReport(world.store)).paths;
    assert.deepEqual(
      path?.steps.map(({ blocked }) => blocked),
      [[], ["fold is not produced yet"]],
    );
    const { failure } = path?.batches.find(({ failed }) => failed > 0) ?? {};
    assert.deepEqual(
      { ...failure, error: failure?.error.split("\n")[0] },
      { asset: "fir", step: "fold", kind: "stage", ran: "local", error: "a hole", others: 0 },
    );
    assert.ok(path?.batches.every(({ failed, failure }) => failed > 0 || failure === undefined));
  });

  test("the place of a step is where its jobs ran, whatever was asked, and the place asked for until then", () => {
    const report = stepsReport(world.store);
    const asked = report.assets.flatMap(({ runs }) => runs.flatMap(({ steps }) => steps));
    for (const step of asked.filter(({ stage }) => stage === "fold")) {
      step.placement = step.state === "done" ? "local" : "auto";
      if (step.state === "done") step.run = { ...step.run, where: { place: "rented", placement: "rented" } };
      else delete step.run;
    }
    const [queued, ranBeforePlacesWereRecorded] = asked.filter(
      ({ stage, kind }) => stage === "fold" && kind === "stage",
    );
    assert.ok(queued && ranBeforePlacesWereRecorded);
    Object.assign(ranBeforePlacesWereRecorded, { placement: "cpu", run: undefined });
    Object.assign(queued, { state: "queued", placement: "local", run: undefined, started_at: undefined });
    for (const step of asked.filter(({ stage }) => stage === "crease")) {
      step.placement = "rented";
      delete step.run;
    }
    assert.deepEqual(
      pathsOf(report).paths[0]?.steps.map(({ where }) => where),
      [["cpu", "rented"], ["rented"]],
    );
  });
});

describe("a step says whether any of its jobs ran", () => {
  test("a stop does not undo a job that ran, and a job that never started did not run", () => {
    const world = makeWorld();
    const drawn = { gate: "owner" as const, params: { files: ["a.png"] } };
    add(world, "mugs", ["mug"], [stage("glaze", drawn), stage("fire", { needs: ["glaze"] })]);
    cli(world, "run");
    assert.equal(cli(world, "stop", "--batch", "mugs", "--reason", "the glaze is wrong").code, 0);
    const [path] = pathsOf(stepsReport(world.store)).paths;
    assert.deepEqual(
      path?.steps.map(({ name, ran, counts }) => [name, ran, counts.blocked]),
      [
        ["glaze", true, 1],
        ["fire", false, 1],
      ],
    );
  });
});

describe("a gate that nobody is asked about, because a newer version replaced its picture", () => {
  test("blocks no step: the job is done, and gives no reason to act", () => {
    const world = makeWorld();
    add(world, "mugs", ["mug"], [stage("glaze", { gate: "owner", params: { files: ["a.png"] } })]);
    cli(world, "run");
    const report = stepsReport(world.store);
    const why = "replaced by Version 2" as const;
    const gate = report.assets[0]?.runs[0]?.steps.find(({ kind }) => kind === "gate");
    assert.ok(gate);
    Object.assign(gate, { notAsked: { version: 1, by: 2, why }, detail: why });
    const { paths, answers } = pathsOf(report);
    const [glaze] = paths[0]?.steps ?? [];
    assert.deepEqual([glaze?.counts.done, glaze?.counts.blocked, glaze?.blocked], [1, 0, []]);
    assert.deepEqual([answers.blocked, answers.waitingForYou], [0, 0]);
  });
});

describe("a batch that a newer one redid or replaced", () => {
  const PICTURE = { files: ["a.png"] };
  const MODEL = { files: ["a.glb"] };
  const FAILS = { fail: "out of ink" };
  const lineIn = (world: World, name: string) =>
    pathsOf(stepsReport(world.store))
      .paths.flatMap(({ batches }) => batches)
      .find((line) => line.name === name);
  const redoneIn = (world: World, name: string) => lineIn(world, name)?.redone_by;
  const replacementIn = (world: World, name: string) => lineIn(world, name)?.replaced_by;
  const asset = (id: string, params: Record<string, Record<string, unknown>>) => ({ id, kind: "prop", params });
  const queue = (world: World, name: string, assets: Parameters<typeof batch>[2], stages: string[]) => {
    const chain = stages.map((each, at) => stage(each, { needs: stages.slice(Math.max(0, at - 1), at) }));
    assert.equal(addBatch(world, batch(world, name, assets, chain, { round: name })).code, 0);
  };
  const run = (world: World, name: string) => cli(world, "run", "--batch", name);

  test("is redone when its failed jobs all have a later result of the same kind", () => {
    const world = makeWorld();
    const drawn = asset("fan", { sketch: PICTURE });
    queue(world, "old", [asset("mug", { sketch: FAILS }), asset("jug", { sketch: FAILS }), drawn], ["sketch"]);
    run(world, "old");
    queue(world, "newer", [asset("mug", { paint: PICTURE })], ["paint"]);
    run(world, "newer");
    assert.equal(redoneIn(world, "old"), undefined, "jug has no later result");
    queue(world, "newest", [asset("jug", { paint: PICTURE })], ["paint"]);
    assert.equal(redoneIn(world, "old"), undefined, "a queued job replaces nothing yet");
    run(world, "newest");
    assert.deepEqual(redoneIn(world, "old"), ["newer", "newest"]);
    assert.equal(redoneIn(world, "newer"), undefined);
    assert.equal(replacementIn(world, "old"), undefined, "nobody said that it was replaced");
  });

  test("is not redone when it is one whose step never showed what it makes", () => {
    const world = makeWorld();
    queue(world, "sculpts", [asset("mug", { sculpt: FAILS })], ["sculpt"]);
    run(world, "sculpts");
    queue(world, "sketches", [asset("mug", { sketch: PICTURE })], ["sketch"]);
    run(world, "sketches");
    assert.equal(redoneIn(world, "sculpts"), undefined);
  });

  test("is not redone when it is one that failed after the other batch made its result", () => {
    const world = makeWorld();
    queue(world, "old", [asset("mug", { sketch: FAILS }), asset("fan", { sketch: PICTURE })], ["sketch"]);
    queue(world, "newer", [asset("mug", { paint: PICTURE })], ["paint"]);
    run(world, "newer");
    run(world, "old");
    assert.equal(redoneIn(world, "old"), undefined);
  });

  test("is not redone when it is one with a step left that nothing has made since", () => {
    const world = makeWorld();
    const whole = asset("fan", { sketch: PICTURE, sculpt: MODEL });
    queue(world, "old", [asset("mug", { sketch: FAILS, sculpt: MODEL }), whole], ["sketch", "sculpt"]);
    run(world, "old");
    queue(world, "icons", [asset("mug", { icon: PICTURE })], ["icon"]);
    run(world, "icons");
    assert.equal(redoneIn(world, "old"), undefined, "its model was never made");
    queue(world, "meshes", [asset("mug", { mesh: MODEL })], ["mesh"]);
    run(world, "meshes");
    assert.deepEqual(redoneIn(world, "old"), ["icons", "meshes"], "both of its results were made since");
  });

  test("is not redone when it is one with more steps missing than results made since", () => {
    const world = makeWorld();
    const whole = asset("fan", { sculpt: MODEL, rig: MODEL });
    queue(world, "old", [asset("mug", { sculpt: { fail: "no clay" } }), whole], ["sculpt", "rig"]);
    run(world, "old");
    queue(world, "meshes", [asset("mug", { mesh: MODEL })], ["mesh"]);
    run(world, "meshes");
    assert.equal(redoneIn(world, "old"), undefined, "one model does not stand for two steps");
  });

  test("is not redone when it is one whose check failed before a step that nothing has made since", () => {
    const world = makeWorld();
    const whole = { sculpt: MODEL, rig: MODEL };
    queue(world, "old", [asset("mug", whole), asset("fan", whole)], ["sculpt", "rig"]);
    run(world, "old");
    queue(world, "meshes", [asset("mug", { mesh: MODEL })], ["mesh"]);
    run(world, "meshes");
    const report = stepsReport(world.store);
    const old = report.assets.find(({ id }) => id === "mug")?.runs.find(({ batch }) => batch === "old");
    const [sculpt, rig] = (old?.steps ?? []).filter(({ kind }) => kind === "stage");
    assert.ok(old && sculpt && rig);
    rig.state = "queued";
    old.steps.push({ ...sculpt, id: "check", kind: "gate", gate: "checks", state: "failed", outputs: [] });
    const line = pathsOf(report)
      .paths.flatMap(({ batches }) => batches)
      .find(({ name }) => name === "old");
    assert.equal(line?.failed, 1);
    assert.equal(line?.redone_by, undefined, "one mesh does not stand for the model and its rig");
  });

  const partlyRun = (world: World, queued: string[]) => {
    const failed = asset("mug", { sketch: FAILS });
    const drawn = asset("fan", { sketch: PICTURE });
    queue(world, "old", [failed, ...queued.map((id) => asset(id, { sketch: PICTURE })), drawn], ["sketch"]);
    run(world, "old");
    const redoneOf = () => {
      const report = stepsReport(world.store);
      const runs = report.assets.filter(({ id }) => queued.includes(id)).flatMap((each) => each.runs);
      for (const step of runs.filter(({ batch }) => batch === "old").flatMap(({ steps }) => steps)) {
        Object.assign(step, { state: "queued", outputs: [] });
        delete step.started_at;
        delete step.ended_at;
      }
      return pathsOf(report)
        .paths.flatMap(({ batches }) => batches)
        .find(({ name }) => name === "old")?.redone_by;
    };
    return redoneOf;
  };
  const paint = (world: World, name: string, ids: string[]) => {
    queue(
      world,
      name,
      ids.map((id) => asset(id, { paint: PICTURE })),
      ["paint"],
    );
    run(world, name);
  };

  test("is redone when its queued jobs have a later result too, and not before", () => {
    const world = makeWorld();
    const redoneOf = partlyRun(world, ["jug", "cup"]);
    paint(world, "newer", ["mug", "jug"]);
    assert.equal(redoneOf(), undefined, "cup still needs its picture");
    paint(world, "newest", ["cup"]);
    assert.deepEqual(redoneOf(), ["newer", "newest"]);
  });

  test("is not redone when a queued job has only a result from before the failure", () => {
    const world = makeWorld();
    paint(world, "early", ["jug"]);
    const redoneOf = partlyRun(world, ["jug"]);
    paint(world, "newer", ["mug"]);
    assert.equal(redoneOf(), undefined);
  });

  test("is redone when one of its failed jobs was tried again by a later batch that made it", () => {
    const world = makeWorld();
    const drawn = asset("fan", { sketch: PICTURE });
    queue(world, "old", [asset("mug", { sketch: FAILS }), asset("jug", { sketch: FAILS }), drawn], ["sketch"]);
    run(world, "old");
    paint(world, "newer", ["mug"]);
    queue(world, "again", [asset("jug", { sketch: PICTURE })], ["sketch"]);
    assert.equal(redoneIn(world, "old"), undefined, "the new try has not run");
    run(world, "again");
    assert.equal(pathsOf(stepsReport(world.store)).answers.failed, 1, "only mug still counts as failed");
    assert.deepEqual(redoneIn(world, "old"), ["newer", "again"]);
  });

  const redrawn = (gate?: "owner") => {
    const world = makeWorld();
    const drawn = asset("fan", { sketch: PICTURE });
    queue(world, "old", [asset("mug", { sketch: FAILS }), drawn], ["sketch"]);
    run(world, "old");
    const paints = [stage("paint", gate ? { gate } : {})];
    addBatch(world, batch(world, "newer", [asset("mug", { paint: PICTURE })], paints, { round: "newer" }));
    run(world, "newer");
    return world;
  };

  test("is redone by a result that waits for review, and not by one that the person refused", () => {
    for (const gate of ["owner", undefined] as const) {
      const world = redrawn(gate);
      assert.deepEqual(redoneIn(world, "old"), ["newer"]);
      const outputs = readManifestJson(world, "mug").rounds.newer?.stages.paint?.outputs ?? {};
      const refused = { asset: "mug", round: "newer", stage: "paint", decision: "redo" as const };
      review(world, [{ ...refused, outputs, comment: "too dark" }]);
      assert.equal(redoneIn(world, "old"), undefined);
    }
  });

  test("is not redone by a result whose check failed or whose file is gone", () => {
    const world = redrawn("owner");
    const report = stepsReport(world.store);
    const steps = report.assets.flatMap(({ runs }) => runs.flatMap((each) => each.steps));
    const gate = steps.find(({ kind, stage }) => kind === "gate" && stage === "paint");
    const [file] = steps.find(({ kind, stage }) => kind === "stage" && stage === "paint")?.outputs ?? [];
    assert.ok(gate && file);
    const redoneWith = (change: object) => {
      const changed = structuredClone(report);
      for (const step of changed.assets.flatMap(({ runs }) => runs.flatMap((each) => each.steps)))
        if (step.stage === "paint") Object.assign(step, change);
      const lines = pathsOf(changed).paths.flatMap(({ batches }) => batches);
      return lines.find(({ name }) => name === "old")?.redone_by;
    };
    assert.deepEqual(redoneWith({}), ["newer"]);
    assert.equal(redoneWith({ refused: true }), undefined, "a refusal that a later version answered is still one");
    gate.state = "failed";
    const old = pathsOf(report).paths.flatMap(({ batches }) => batches);
    assert.equal(old.find(({ name }) => name === "old")?.redone_by, undefined);
    rmSync(join(world.store, file.path));
    assert.equal(redoneIn(world, "old"), undefined);
  });

  const twoAssets = (
    world: World,
    jug: Record<string, Record<string, unknown>>,
    stages: Parameters<typeof batch>[3],
  ) => {
    const both = [asset("mug", { sketch: FAILS }), asset("jug", jug), asset("fan", { sketch: PICTURE, sculpt: MODEL })];
    assert.equal(addBatch(world, batch(world, "old", both, stages, { round: "old" })).code, 0);
    run(world, "old");
  };
  const sendBack = (world: World, id: string, round: string, name: string) => {
    const outputs = readManifestJson(world, id).rounds[round]?.stages[name]?.outputs ?? {};
    review(world, [{ asset: id, round, stage: name, decision: "redo", outputs, comment: "too dark" }]);
  };

  test("is not redone by its own earlier result that another batch shares", () => {
    const world = makeWorld();
    const held = stage("sculpt", { gate: "owner" });
    const jug = { sculpt: MODEL, rig: MODEL };
    const mug = asset("mug", { sculpt: { fail: "no clay" } });
    const rig = stage("rig", { needs: ["sculpt"] });
    assert.equal(addBatch(world, batch(world, "old", [mug, asset("jug", jug)], [held, rig], { round: "old" })).code, 0);
    run(world, "old");
    queue(world, "parts", [asset("fan", { rig: MODEL })], ["rig"]);
    run(world, "parts");
    queue(world, "meshes", [asset("mug", { mesh: MODEL, bones: MODEL })], ["mesh", "bones"]);
    run(world, "meshes");
    const bake = stage("bake", { needs: ["sculpt"] });
    const shared = batch(world, "bakes", [asset("jug", { sculpt: MODEL, bake: MODEL })], [held, bake], {
      round: "old",
    });
    assert.equal(addBatch(world, shared).code, 0);
    assert.equal(redoneIn(world, "old"), undefined, "the rig of jug was never made");
  });

  test("is not redone by a result that is neither a picture nor a model", () => {
    const world = makeWorld();
    queue(world, "old", [asset("mug", { sketch: FAILS }), asset("fan", { sketch: PICTURE })], ["sketch"]);
    run(world, "old");
    queue(world, "newer", [asset("mug", { measure: { files: ["scores.json"] } })], ["measure"]);
    run(world, "newer");
    assert.equal(redoneIn(world, "old"), undefined);
  });

  test("is not redone when the person asked for a redo in it after the newer result", () => {
    const world = makeWorld();
    twoAssets(world, { sketch: PICTURE }, [stage("sketch")]);
    paint(world, "newer", ["mug", "jug"]);
    assert.deepEqual(redoneIn(world, "old"), ["newer"]);
    sendBack(world, "jug", "old", "sketch");
    assert.equal(redoneIn(world, "old"), undefined);
  });

  test("is redone when each of its failed jobs was tried again under the same name", () => {
    const world = makeWorld();
    queue(world, "old", [asset("mug", { sketch: FAILS }), asset("fan", { sketch: PICTURE })], ["sketch"]);
    run(world, "old");
    queue(world, "again", [asset("mug", { sketch: PICTURE })], ["sketch"]);
    run(world, "again");
    assert.deepEqual(redoneIn(world, "old"), ["again"]);
  });

  test("is not redone by a result from before its last attempt, one cut short included", () => {
    const world = makeWorld();
    const cups = ["mug", "jug"].map((id) => asset(id, { sketch: FAILS }));
    queue(world, "old", [...cups, asset("fan", { sketch: PICTURE })], ["sketch"]);
    run(world, "old");
    paint(world, "newer", ["mug", "jug"]);
    const report = stepsReport(world.store);
    const redoneNow = () => {
      const lines = pathsOf(report).paths.flatMap(({ batches }) => batches);
      return lines.find(({ name }) => name === "old")?.redone_by;
    };
    assert.deepEqual(redoneNow(), ["newer"]);
    const jug = report.assets.find(({ id }) => id === "jug")?.runs.find((each) => each.batch === "old")?.steps[0];
    assert.ok(jug);
    delete jug.ended_at;
    Object.assign(jug, { state: "stopped", started_at: "2999-01-01T00:00:00.000Z" });
    assert.equal(redoneNow(), undefined);
  });

  const modelSentBack = (gone: Record<string, Record<string, unknown>> = {}) => {
    const world = makeWorld();
    queue(world, "old", [asset("mug", { mesh: { fail: "no clay" } }), asset("fan", { mesh: MODEL })], ["mesh"]);
    run(world, "old");
    queue(world, "newer", [asset("mug", { sculpt: MODEL, texture: MODEL, ...gone })], ["sculpt", "texture"]);
    run(world, "newer");
    assert.deepEqual(redoneIn(world, "old"), ["newer"]);
    sendBack(world, "mug", "newer", "texture");
    return world;
  };
  const sharing = (world: World, name: string, own: string, params: Record<string, unknown>) => {
    const stages = [stage("sculpt"), stage(own, { needs: ["sculpt"] })];
    const spec = batch(world, name, [asset("mug", { sculpt: MODEL, [own]: params })], stages, { round: "newer" });
    assert.equal(addBatch(world, spec).code, 0);
  };

  test("is not redone by a step of a model that the person sent back, whoever shares its file", () => {
    const world = modelSentBack();
    assert.equal(redoneIn(world, "old"), undefined);
    sharing(world, "bakes", "bake", MODEL);
    assert.equal(redoneIn(world, "old"), undefined, "a queued batch made nothing");
  });

  test("is not redone while the redo of a refused model has not succeeded", () => {
    const world = modelSentBack({ texture: { ...MODEL, fail_redo: "no paint" } });
    run(world, "newer");
    const steps = stepsReport(world.store).assets.flatMap(({ runs }) => runs.flatMap((each) => each.steps));
    const failed = steps.filter((step) => step.stage === "texture" && step.state === "failed");
    assert.equal(failed.length, 1, "the redo ran and failed");
    assert.equal(redoneIn(world, "old"), undefined);
  });

  test("names the batch that made the newer result, not one that only shares it", () => {
    const world = redrawn();
    const paints = [stage("paint"), stage("frame", { needs: ["paint"] })];
    const mug = asset("mug", { paint: PICTURE, frame: PICTURE });
    assert.equal(addBatch(world, batch(world, "later", [mug], paints, { round: "newer" })).code, 0);
    assert.deepEqual(redoneIn(world, "old"), ["newer"]);
  });

  test("is not redone by a mask or a view, but a mask is by a mask", () => {
    const world = makeWorld();
    const whole = asset("fan", { sketch: PICTURE, mask: PICTURE });
    queue(world, "old", [asset("mug", { sketch: FAILS }), whole], ["sketch"]);
    run(world, "old");
    for (const name of ["mask", "views"]) {
      queue(world, name, [asset("mug", { [name]: PICTURE })], [name]);
      run(world, name);
      assert.equal(redoneIn(world, "old"), undefined, name);
    }
    queue(world, "masks", [asset("jug", { mask: FAILS }), asset("fan", { mask: PICTURE })], ["mask"]);
    run(world, "masks");
    queue(world, "again", [asset("jug", { mask: { files: ["b.png"] } })], ["mask"]);
    run(world, "again");
    assert.deepEqual(redoneIn(world, "masks"), ["again"]);
  });

  test("is not redone when the later try of one of its failed jobs failed too", () => {
    const world = makeWorld();
    const drawn = asset("fan", { sketch: PICTURE });
    queue(world, "old", [asset("mug", { sketch: FAILS }), asset("jug", { sketch: FAILS }), drawn], ["sketch"]);
    run(world, "old");
    paint(world, "newer", ["mug"]);
    queue(world, "again", [asset("jug", { sketch: { fail: "still no ink" } })], ["sketch"]);
    run(world, "again");
    assert.equal(redoneIn(world, "old"), undefined);
  });

  test("is replaced when a person stopped it for a batch that exists", () => {
    const world = makeWorld();
    for (const name of ["first", "second", "third"]) queue(world, name, [asset(name, { sketch: FAILS })], ["sketch"]);
    cli(world, "run");
    const stop = (name: string, reason: string) => cli(world, "stop", "--batch", name, "--reason", reason);
    stop("first", "Replaced by second: only the cups go now");
    stop("second", "replaced by nobody-knows");
    assert.equal(replacementIn(world, "first"), "second");
    assert.equal(replacementIn(world, "second"), undefined);
    stop("third", "replaced by third");
    assert.equal(replacementIn(world, "third"), undefined, "a batch does not replace itself");
  });
});

describe("a job that failed in a batch stopped later", () => {
  test("is failed at its step, as in the list of failures, and what waits for it is blocked by the stop", () => {
    const world = makeWorld();
    const broken = { id: "chest", kind: "prop", params: { fold: { fail: "a hole" } } };
    const stages = [stage("fold", { params: { files: ["a.png"] } }), stage("crease", { needs: ["fold"] })];
    assert.equal(addBatch(world, batch(world, "boxes", ["crate", broken], stages)).code, 0);
    cli(world, "run");
    assert.equal(cli(world, "stop", "--batch", "boxes", "--reason", "wrong size").code, 0);
    const { paths, answers } = pathsOf(stepsReport(world.store));
    assert.deepEqual(
      paths[0]?.steps.map(({ counts, blocked }) => [counts.failed, counts.blocked, blocked]),
      [
        [1, 0, []],
        [0, 1, ["wrong size"]],
      ],
    );
    assert.equal(answers.failed, 1);
  });
});

describe("the steps of a path follow their needs", () => {
  let world: World;
  const report = () => stepsReport(world.store);

  before(() => {
    world = makeWorld();
    add(
      world,
      "seeds",
      ["kettle", "crate"],
      [
        stage("draw", { params: { files: ["a.png"] } }),
        stage("mesh", { needs: ["draw"], placement: "cpu", params: { fail: "no mesh" } }),
        stage("draw-seed-2", { params: { files: ["a.png"] } }),
        stage("mesh-seed-2", { needs: ["draw-seed-2"], gate: "owner" }),
      ],
    );
    cli(world, "run");
    add(world, "more", ["stool"], [stage("mesh-seed-2", { needs: [] })]);
  });

  test("a stage, what needs it and a second seed pair are one path of four steps in needs order", () => {
    const { paths } = pathsOf(report());
    assert.equal(paths.length, 1);
    assert.deepEqual(
      paths[0]?.steps.map(({ name, needs, where, gate }) => [name, needs, where, gate]),
      [
        ["draw", [], ["local"], "checks"],
        ["draw-seed-2", [], ["local"], "checks"],
        ["mesh", ["draw"], ["cpu"], "checks"],
        ["mesh-seed-2", ["draw-seed-2"], ["local"], "owner"],
      ],
    );
    assert.deepEqual(
      paths[0]?.batches.map(({ name }) => name),
      ["seeds", "more"],
    );
  });

  test("the counts of each step match the jobs", () => {
    const { paths, answers } = pathsOf(report());
    assert.deepEqual(
      paths[0]?.steps.map(({ counts }) => counts),
      [
        { ...noJobs, done: 2 },
        { ...noJobs, done: 2 },
        { ...noJobs, failed: 2 },
        { ...noJobs, "waiting-for-you": 2, queued: 1 },
      ],
    );
    assert.equal(answers.failed, 2);
    assert.equal(answers.waitingForYou, 2);
    assert.equal(paths[0]?.batches[0]?.failed, 2);
  });

  test("the recipe that covers a step names the step that comes next, not the line", () => {
    const only = makeWorld();
    add(only, "pictures", ["kettle"], [stage("draw")]);
    const [path] = pathsOf(stepsReport(only.store), RECIPE).paths;
    assert.equal(path?.label, "draw");
    assert.deepEqual(path?.next, { step: "cut", label: "Draw the pictures" });
    add(only, "cutouts", ["crate"], [stage("draw"), stage("cut", { needs: ["draw"] })]);
    assert.deepEqual(pathsOf(stepsReport(only.store), RECIPE).paths[0]?.next, {
      step: "mesh",
      label: "Make the model",
    });
  });

  test("a line of several steps is named by its first and its last", () => {
    const only = makeWorld();
    add(
      only,
      "boxes",
      ["crate"],
      [stage("fold"), stage("glue", { needs: ["fold"] }), stage("wax", { needs: ["glue"] })],
    );
    assert.equal(pathsOf(stepsReport(only.store), RECIPE).paths[0]?.label, "fold to wax (3 steps)");
  });

  test("nothing comes next after the last step of the recipe", () => {
    const [path] = pathsOf(report(), RECIPE).paths;
    assert.equal(path?.next, undefined);
  });

  test("a recipe that covers nothing changes nothing", () => {
    assert.deepEqual(pathsOf(report(), UNRELATED), pathsOf(report()));
  });
});

describe("a path keeps every batch", () => {
  test("a refused batch has no steps and is still a path of its own", () => {
    const world = makeWorld();
    add(world, "needs-bulk", ["urn"], [stage("draw", { storage: "bulk" })]);
    const [path] = pathsOf(stepsReport(world.store)).paths;
    assert.equal(path?.label, "needs-bulk");
    assert.deepEqual(path?.steps, []);
    assert.equal(path?.approval, undefined);
    assert.equal(path?.batches[0]?.standing, "refused");
  });

  test("a job whose runner ended does not count as running in its batch", () => {
    const world = makeWorld();
    add(world, "cut-short", ["urn"], [stage("draw")]);
    const report = stepsReport(world.store);
    const step = report.assets[0]?.runs[0]?.steps[0];
    assert.ok(step);
    step.state = "running";
    const batchWhen = (runnerWorks: boolean) =>
      pathsOf(report, undefined, { runnerWorks, held: new Set() }).paths[0]?.batches[0];
    assert.equal(batchWhen(true)?.running, 1);
    assert.equal(batchWhen(false)?.running, 0);
    assert.equal(batchWhen(false)?.standing, "ready to start");
  });

  test("a batch of which a later batch redoes one asset still says what it waits for", () => {
    const world = makeWorld();
    const draws = (file: string) => stage("draw", { gate: "owner", params: { files: [file] } });
    add(world, "pair", ["urn", "crate"], [draws("a.png")]);
    cli(world, "run");
    const outputs = readManifestJson(world, "crate").rounds.r1?.stages["draw"]?.outputs ?? {};
    review(world, [{ asset: "crate", stage: "draw", decision: "approved", outputs }]);
    add(world, "redraw", ["urn"], [draws("b.png")], { round: "r2" });
    const { paths, answers } = pathsOf(stepsReport(world.store));
    assert.deepEqual(
      paths[0]?.batches.map(({ name, standing, done, total, redone }) => [name, standing, done, total, redone]),
      [
        ["pair", "waiting for you", 2, 2, 1],
        ["redraw", "ready to start", 0, 1, undefined],
      ],
    );
    assert.deepEqual(answers.next, { batch: "pair", standing: "waiting for you" });
  });

  test("a redo queued behind the running job is ready to start", () => {
    const world = makeWorld();
    add(world, "works", ["urn"], [stage("draw")]);
    add(world, "behind", ["urn"], [stage("draw", { params: { files: ["b.png"] } })], { round: "r2" });
    const report = stepsReport(world.store);
    const step = report.assets[0]?.runs[0]?.steps[0];
    assert.ok(step);
    step.state = "running";
    assert.deepEqual(
      pathsOf(report).paths[0]?.batches.map(({ name, standing, total }) => [name, standing, total]),
      [
        ["works", "running", 1],
        ["behind", "ready to start", 1],
      ],
    );
  });

  test("a batch held for release is on hold", () => {
    const world = makeWorld();
    queueOnHold(world.store, batch(world, "later", ["urn"], [stage("draw")]), "later.json");
    const { paths, answers } = pathsOf(stepsReport(world.store), undefined, {
      runnerWorks: false,
      held: new Set(["later"]),
    });
    assert.equal(paths[0]?.batches[0]?.standing, "on hold");
    assert.equal(paths[0]?.batches[0]?.reason, HELD_FOR_RELEASE);
    assert.deepEqual(answers.next, { batch: "later", standing: "on hold" });
  });

  test("a job that a later batch did again counts once, at the later batch", () => {
    const world = makeWorld();
    add(world, "first", ["urn"], [stage("draw", { params: { fail: "out of memory" } })]);
    cli(world, "run");
    add(world, "again", ["urn"], [stage("draw", { params: { files: ["a.png"] } })], { round: "r2" });
    cli(world, "run", "--batch", "again");
    const { paths, answers } = pathsOf(stepsReport(world.store));
    assert.deepEqual(paths[0]?.steps[0]?.counts, { ...noJobs, done: 1 });
    assert.equal(answers.failed, 0);
    assert.deepEqual(
      paths[0]?.batches.map(({ name, standing, done, total, redone }) => [name, standing, done, total, redone]),
      [
        ["first", "failed", 0, 1, 1],
        ["again", "done", 1, 1, undefined],
      ],
    );
  });

  test("the cost of a batch counts once however many assets it has, with who started its machine", () => {
    const world = makeWorld();
    add(world, "shapes", ["urn", "crate"], [stage("draw")]);
    const folder = join(world.store, "_pipeline", "rentals", "instances");
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, "one.json"),
      JSON.stringify({
        name: "one",
        batch: "shapes",
        stages: ["draw"],
        gpu_type: "Example GPU",
        price_per_hour: 2,
        created_at: "2026-01-01T10:00:00.000Z",
        running_at: "2026-01-01T10:00:00.000Z",
        deleted_at: "2026-01-01T11:00:00.000Z",
        started_by: { kind: "agent", name: "session shapes" },
      }),
    );
    const { paths, answers } = pathsOf(stepsReport(world.store));
    assert.equal(paths[0]?.cost, 2);
    assert.equal(paths[0]?.batches[0]?.cost, 2);
    assert.deepEqual(paths[0]?.batches[0]?.started_by, { kind: "agent", name: "session shapes" });
    assert.equal(answers.cost.spent, 2);
  });

  test("an empty store has no path and nothing comes next", () => {
    const { paths, answers } = pathsOf(stepsReport(makeWorld().store), RECIPE);
    assert.deepEqual(paths, []);
    assert.equal(answers.next, null);
  });
});
