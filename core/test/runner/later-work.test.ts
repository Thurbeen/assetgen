import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { keepVersion } from "../../src/current-version.ts";
import { loadManifest } from "../../src/runner/plan.ts";
import { versionsOf } from "../../src/versions.ts";
import { stepsReport } from "../../src/steps.ts";
import {
  creations,
  enabled,
  PRICE_PER_HOUR,
  RTX_4090,
  rentalWorld,
  rentedBatch,
  startProvider,
  writeSettings,
} from "../rental/support.ts";
import {
  addBatch,
  batch,
  cli,
  cliStart,
  fakeWorker,
  makeWorld,
  readManifestJson,
  review,
  stage,
  started,
  until,
  type World,
  workerNotes,
} from "./support.ts";

type Assets = Parameters<typeof batch>[2];
type Stages = Parameters<typeof batch>[3];
type Pins = Record<string, { file: string; sha256: string }>;

const queue = (world: World, name: string, assets: Assets, stages: Stages, more = {}) =>
  assert.equal(addBatch(world, batch(world, name, assets, stages, { round: name, ...more })).code, 0);
const run = (world: World, name: string) => cli(world, "run", "--batch", name);
const make = (world: World, name: string, assets: Assets, stages: Stages) => {
  queue(world, name, assets, stages);
  return run(world, name);
};
const madeModel = (step = "sculpt") => [stage(step, { params: { files: ["b.glb"] } })];
const outputOf = (world: World, round: string, step: string) => {
  const outputs = readManifestJson(world, "lantern").rounds[round]?.stages[step]?.outputs ?? {};
  const [[file, sha256] = ["", ""]] = Object.entries(outputs);
  return { file, sha256 };
};
const pinned = (step: string, inputs: Pins, params: Record<string, unknown>) => [
  { id: "lantern", kind: "prop", params: { [step]: params }, inputs: { [step]: inputs } },
];
const approve = (world: World, asset: string, round: string, step: string) => {
  const outputs = readManifestJson(world, asset).rounds[round]?.stages[step]?.outputs ?? {};
  review(world, [{ asset, round, stage: step, decision: "approved", outputs }]);
};
const refusesOld = (world: World, said: RegExp) => {
  const had = started(world).length;
  const refused = run(world, "old");
  assert.match(refused.stderr, said);
  assert.equal(refused.code, 1);
  assert.equal(started(world).length, had, "no job starts");
};

describe("a job that did not end by itself", () => {
  test("cut short when its runner was killed: later work covers it in the lists and at the start", async () => {
    const world = makeWorld();
    const go = join(world.store, "..", "go");
    queue(world, "old", ["lantern"], [stage("sculpt", { params: { files: ["a.glb"], hold_until_file: go } })]);
    const runner = cliStart(world, "run", "--batch", "old");
    await until(() => started(world).length === 1, "the job started");
    runner.child.kill("SIGKILL");
    await runner.exited;
    process.kill(workerNotes(world).at(-1)?.pid ?? 0, "SIGKILL");
    writeFileSync(go, "");
    assert.match(cli(world, "status").stdout, /batch run old/, "nothing made it yet");
    make(world, "newer", ["lantern"], madeModel());
    assert.doesNotMatch(cli(world, "status").stdout, /next: .*batch run old/);
    refusesOld(world, /made by newer/);
    cli(world, "run", "--all");
    assert.equal(started(world).length, 2, "--all leaves it out");
  });

  test("failed before it started: the journal says when, so later work covers it", () => {
    const world = makeWorld();
    const sculpt = [stage("sculpt", { params: { files: ["a.glb"] } })];
    queue(world, "old", ["lantern"], sculpt, { workers: { fake: fakeWorker(world, 999_999) } });
    run(world, "old");
    assert.equal(started(world).length, 0);
    make(world, "newer", ["lantern"], madeModel());
    refusesOld(world, /made by newer/);
  });

  test("refused a machine: no second machine once a later batch made the work", async (t) => {
    const world = rentalWorld();
    const provider = await startProvider(t);
    const allow = (more = {}) =>
      writeSettings(world, enabled(provider, { prices: { [RTX_4090]: PRICE_PER_HOUR }, ...more }));
    allow({ agentCap: 0 });
    addBatch(world, rentedBatch("old", ["lantern"], {}, { round: "old" }));
    run(world, "old");
    allow();
    addBatch(world, rentedBatch("newer", ["lantern"], { seed: 2 }, { round: "newer" }));
    assert.equal(run(world, "newer").code, 0);
    assert.match(run(world, "old").stderr, /made by newer/);
    allow({ agentCap: 0 });
    cli(world, "run", "--batch", "old", "--again");
    allow();
    assert.match(run(world, "old").stderr, /made by newer/, "a refused --again starts nothing and changes nothing");
    assert.equal(creations(await provider.state()).length, 1);
  });
});

test("a refusal does not date a batch that made a step of its own since", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  const allow = (more = {}) =>
    writeSettings(world, enabled(provider, { prices: { [RTX_4090]: PRICE_PER_HOUR }, ...more }));
  const onGpu = (step: string, more = {}) => stage(step, { worker: "gpu", placement: "rented", ...more });
  allow({ agentCap: 0 });
  const both = [onGpu("trim", { gate: "owner" }), onGpu("sculpt", { needs: ["trim"] })];
  addBatch(world, rentedBatch("old", ["lantern"], {}, { round: "old", stages: both }));
  run(world, "old");
  allow();
  const alone = [onGpu("sculpt", { params: { seed: 2 } })];
  addBatch(world, rentedBatch("newer", ["lantern"], {}, { round: "newer", stages: alone }));
  run(world, "newer");
  run(world, "old");
  approve(world, "lantern", "old", "trim");
  assert.equal(run(world, "old").code, 0, "its sculpt is newer work than the one of newer");
  const madeBy = Object.values(readManifestJson(world, "lantern").rounds).map(
    ({ stages }) => stages.sculpt?.run?.batch,
  );
  assert.ok(madeBy.includes("old"));
});

test("a job that waits for an approval, beside a covered job, starts nothing until it is approved", () => {
  const world = makeWorld();
  const sculpt = (id: string, params: Record<string, unknown>) => ({ id, kind: "prop", params: { sculpt: params } });
  const assets = [sculpt("anvil", { files: ["a.glb"] }), sculpt("lantern", { files: ["a.glb"], fail_in_round: "old" })];
  const trim = stage("trim", { gate: "owner", params: { files: ["t.png"] } });
  make(world, "old", assets, [trim, stage("sculpt", { needs: ["trim"] })]);
  approve(world, "lantern", "old", "trim");
  run(world, "old");
  make(world, "newer", ["lantern"], madeModel());
  refusesOld(world, /made by newer/);
  approve(world, "anvil", "old", "trim");
  const had = started(world).length;
  run(world, "old");
  assert.ok(started(world).length > had, "the approved one is still to make");
});

test("a failed check beside a covered job starts nothing: a run does not repeat the check", () => {
  const world = makeWorld();
  const sculpt = (id: string, params: Record<string, unknown>) => ({ id, kind: "prop", params: { sculpt: params } });
  const assets = [sculpt("anvil", { files: ["a.glb"] }), sculpt("lantern", { files: ["a.glb"], fail_in_round: "old" })];
  make(world, "old", assets, [stage("sculpt"), stage("rig", { needs: ["sculpt"], params: { files: ["r.glb"] } })]);
  const path = join(world.store, "anvil", "manifest.json");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  const { stages } = manifest.rounds.old;
  delete stages.rig;
  Object.assign(stages.sculpt, {
    state: "produced",
    checks: [{ name: "faces", value: 9, limit: 5, passed: false, message: "too many faces" }],
  });
  writeFileSync(path, JSON.stringify(manifest));
  make(
    world,
    "newer",
    ["lantern"],
    [...madeModel(), stage("rig", { needs: ["sculpt"], params: { files: ["r.glb"] } })],
  );
  refusesOld(world, /made by newer/);
});

describe("pictures and files that are only alike", () => {
  const withPictures = () => {
    const world = makeWorld();
    const drawn = (step: string, needs: string[] = []) =>
      stage(step, { needs, gate: "owner", params: { files: [`${step}.png`] } });
    queue(world, "art", ["lantern"], [drawn("concept"), drawn("paint", ["concept"])]);
    for (const step of ["concept", "paint"]) {
      run(world, "art");
      approve(world, "lantern", "art", step);
    }
    return { world, concept: outputOf(world, "art", "concept"), paint: outputOf(world, "art", "paint") };
  };

  test("a model of an earlier picture of the same version leaves the job in doubt, and says no more than that", () => {
    const { world, concept, paint } = withPictures();
    const params = { files: ["a.glb"], fail_in_round: "old" };
    make(world, "old", pinned("sculpt", { "picture.png": paint }, params), [stage("sculpt")]);
    make(world, "newer", pinned("mesh", { "picture.png": concept }, { files: ["b.glb"] }), [stage("mesh")]);
    refusesOld(world, /newer may have made/);
    const said = stepsReport(world.store).maybe_made?.old?.join(" ") ?? "";
    assert.match(said, /another picture of the same version/);
  });

  test("a model of the current picture is never one of another picture, whoever drew that picture", () => {
    const world = makeWorld();
    queue(world, "art", ["lantern"], [stage("paint", { gate: "owner", params: { files: ["paint.png"] } })]);
    run(world, "art");
    approve(world, "lantern", "art", "paint");
    const older = outputOf(world, "art", "paint");
    writeFileSync(join(world.store, "lantern", "given.png"), "given");
    const given = { file: "given.png", sha256: createHash("sha256").update("given").digest("hex") };
    for (const name of ["first", "kept"])
      make(world, name, pinned("sculpt", { "picture.png": given }, { files: [`${name}.glb`] }), [stage("sculpt")]);
    const version = versionsOf(loadManifest(world.store, "lantern")).at(-1)?.number ?? 0;
    keepVersion(world.store, "lantern", { version, was: 1, kept_by: "owner" });
    const params = { files: ["a.glb"], fail_in_round: "old" };
    make(world, "old", pinned("sculpt", { "picture.png": given }, params), [stage("sculpt")]);
    const both = { "front.png": given, "back.png": older };
    make(world, "newer", pinned("mesh", both, { files: ["b.glb"] }), [stage("mesh")]);
    refusesOld(world, /newer may have made/);
  });

  test("two paints of one concept are pictures of two versions, so the job of the newer one is offered", () => {
    const { world, concept, paint } = withPictures();
    const drawn = pinned("paint", { "concept.png": concept }, { files: ["second.png"] });
    make(world, "art-2", drawn, [stage("paint", { gate: "owner" })]);
    approve(world, "lantern", "art-2", "paint");
    const params = { files: ["a.glb"], fail_in_round: "old" };
    make(world, "old", pinned("sculpt", { "picture.png": outputOf(world, "art-2", "paint") }, params), [
      stage("sculpt"),
    ]);
    make(world, "newer", pinned("mesh", { "picture.png": paint }, { files: ["b.glb"] }), [stage("mesh")]);
    const { made_again, maybe_made } = stepsReport(world.store);
    assert.equal(made_again.old, undefined);
    assert.match(maybe_made?.old?.join(" ") ?? "", /made from another picture; the missing one takes the current/);
  });

  test("two inputs with one file name are both compared", () => {
    const part = (step: string, shape: string) =>
      stage(step, { params: { files: ["model.glb"], shape, draws_from: ["shape"] } });
    const joined = ([body, head]: [string, string], step: string): Stages => [
      part("body", body),
      part("head", head),
      stage(step, { needs: ["body", "head"], params: { files: ["joined.glb"], fail_in_round: "old" } }),
    ];
    for (const other of [
      ["fat", "round"],
      ["slim", "square"],
    ] as [string, string][]) {
      const world = makeWorld();
      make(world, "old", ["lantern"], joined(["slim", "round"], "join"));
      make(world, "newer", ["lantern"], joined(other, "weld"));
      refusesOld(world, /newer may have made/);
    }
  });
});
