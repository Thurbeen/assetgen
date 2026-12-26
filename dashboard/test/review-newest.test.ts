import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, describe, test } from "node:test";
import type { World } from "../../core/test/runner/support.ts";
import { addBatch, batch, cli, makeWorld, readManifestJson, stage } from "../../core/test/runner/support.ts";
import { ROUTES, type Scope } from "../src/api.ts";
import { assetList } from "../src/asset-list.ts";
import type { Config } from "../src/config.ts";
import { inbox } from "../src/inbox.ts";
import { projectLines } from "../src/lines.ts";
import { gatesWaiting, locatedSteps, stepLines } from "../src/pictures.ts";
import { paths, status } from "../src/status.ts";
import { stageReview, steps, workflow } from "../src/steps.ts";
import { type Step, type StepsReport, stepsReport } from "../../core/src/steps.ts";
import { boardOf } from "../../core/src/board.ts";
import { pathsOf } from "../../core/src/paths.ts";
import { workflowGraph } from "../../core/src/workflow-graph.ts";
import { DEFAULT_WORKFLOW } from "../../core/src/workflow.ts";
import { board } from "../src/board.ts";
import { keepVersion } from "../../core/src/current-version.ts";
import { lines as said, snapshot } from "./command-support.ts";
import {
  configFileOf,
  configOf,
  decide,
  draw,
  PICTURE_STAGE,
  storeWithNothingReplaced,
  storeWithReplacedVersions,
} from "./replaced-store.ts";

const asked = (config: Config) =>
  inbox(config).groups.flatMap(({ items }) => items.map(({ asset, round }) => `${asset} ${round}`));
const leftOut = (config: Config) =>
  inbox(config).replaced.map(
    ({ asset, version, why }) => `${asset} ${version} ${why.replace("replaced by Version", "by")}`,
  );
const scopeOf = (config: Config) => ({ config, dashboard: { title: "Demo", projects: [config] }, env: {} }) as Scope;
const statesOf = (config: Config, asset: string) =>
  ROUTES["GET /api/asset-versions"](scopeOf(config), { asset }).versions.map(({ state }) => state);

function waitingEverywhere(config: Config) {
  const { waiting } = status(config);
  const gates = gatesWaiting(config, { waiting });
  const summary = ROUTES["GET /api/summary"](scopeOf(config));
  const review = projectLines(summary).match(/^reviews +(\d+) waiting/m)?.[1];
  return {
    menu: summary.counts.review,
    summaryLine: Number(review),
    page: asked(config).length,
    cards: assetList(config).filter(({ state }) => state === "waiting-for-you").length,
    status: waiting.length,
    gates: gates.flatMap((gate) => gate.waiting).length,
    paths: paths(config).answers.waitingForYou,
    positions: workflow(config).assets.filter(({ status: at }) => at === "waits-on-user").length,
    startPage: ROUTES["GET /api/start"](scopeOf(config)).projects[0]?.waiting,
  };
}
const everywhere = (count: number) =>
  Object.fromEntries(
    ["menu", "summaryLine", "page", "cards", "status", "gates", "paths", "positions", "startPage"].map((name) => [
      name,
      count,
    ]),
  );

describe("Review asks only for the version that nothing has replaced", () => {
  let world: World;
  let config: Config;
  before(() => {
    world = storeWithReplacedVersions();
    config = configOf(world);
  });

  test("an asset asks once, for its newest version with a result, and the newest come first", () => {
    assert.deepEqual(asked(config), ["anvil r3", "oil-lamp r2", "kettle r1"]);
    const dates = inbox(config).groups.flatMap(({ items }) => items.map(({ at }) => Date.parse(at ?? "")));
    assert.deepEqual(
      dates,
      dates.toSorted((a, b) => b - a),
    );
  });

  test("the replaced versions are listed, newest first, with what replaced them", () => {
    assert.deepEqual(leftOut(config), ["lantern 4 by 5", "lantern 3 by 5", "lantern 2 by 5", "anvil 2 by 3"]);
  });

  test("every surface gives the same number", () => {
    assert.deepEqual(waitingEverywhere(config), everywhere(3));
    assert.deepEqual(waitingEverywhere(configOf(storeWithNothingReplaced())), everywhere(2));
  });

  test("the version line says what replaced a waiting version, and keeps an approval and a redo", () => {
    const by5 = "replaced by Version 5";
    assert.deepEqual(statesOf(config, "lantern"), ["redo asked", by5, by5, by5, "approved"]);
    assert.deepEqual(statesOf(config, "anvil"), ["approved", "replaced by Version 3", "checked"]);
    assert.deepEqual(statesOf(config, "oil-lamp"), ["approved", "checked", "failed"]);
    const line = said({ world, config: configFileOf(world) }, "asset", "versions", "anvil");
    assert.match(line, /^ {2}2 .*replaced by Version 3/m);
  });

  test("the lists say it too, and show nothing of it as approved or waiting", () => {
    const listed = stepLines(locatedSteps(config, steps(config)));
    assert.equal(listed.match(/replaced by Version 5/g)?.length, 3);
    assert.deepEqual(
      paths(config)
        .paths.flatMap(({ batches }) => batches)
        .filter(({ standing }) => standing === "waiting for you")
        .map(({ name }) => name)
        .sort(),
      ["draw-1", "draw-2"],
    );
  });

  test("reading it writes nothing", () => {
    const stored = snapshot(world.store);
    waitingEverywhere(config);
    statesOf(config, "lantern");
    assert.deepEqual(snapshot(world.store), stored);
  });
});

const WITH_A_GATE = { ...DEFAULT_WORKFLOW, gates: [{ id: "drawn", label: "Drawn", stages: [PICTURE_STAGE] }] };

const placedOnThePages = (config: Config, asset: string) => {
  const gates = workflowGraph(stepsReport(config.store), WITH_A_GATE).nodes.filter(
    ({ kind, assets }) =>
      kind === "user gate" && assets.some((each) => each.asset === asset && each.state === "waiting-for-you"),
  );
  const card = board(config).assets.find((row) => row.asset === asset);
  return {
    gates: gates.length,
    card: card?.state,
    strip: card?.strip.find(({ step }) => step === PICTURE_STAGE)?.state,
    rows: status(config).waiting.filter((each) => each.asset === asset).length,
  };
};
const WAITS_ON_THE_PAGES = {
  gates: 1,
  card: "waiting-for-you",
  strip: "waiting-for-you",
  rows: 1,
} as const;

test("every page and count shows a kept version that waits, whether the newest is approved or waits too", () => {
  const world = storeWithReplacedVersions();
  const config = configOf(world);
  const kept_by = "owner";
  keepVersion(world.store, "lantern", { version: 2, kept_by, was: 5 });
  assert.deepEqual(waitingEverywhere(config), everywhere(4));
  assert.deepEqual(placedOnThePages(config, "lantern"), WAITS_ON_THE_PAGES);
  assert.deepEqual(placedOnThePages(config, "anvil"), WAITS_ON_THE_PAGES);
  keepVersion(world.store, "anvil", { version: 2, kept_by, was: 3 });
  assert.deepEqual(waitingEverywhere(config), everywhere(4));
  assert.deepEqual(placedOnThePages(config, "anvil"), WAITS_ON_THE_PAGES);
  assert.ok(leftOut(config).includes("anvil 3 asked after Version 2, which you keep"));
});

describe("while a kept version waits, newer work on the same step stays in sight", () => {
  const WAITS = "waiting-for-you";
  let report: StepsReport;
  before(() => {
    const world = storeWithReplacedVersions();
    keepVersion(world.store, "lantern", { version: 2, kept_by: "owner", was: 5 });
    keepVersion(world.store, "oil-lamp", { version: 2, kept_by: "owner", was: 2 });
    report = stepsReport(world.store);
  });
  const newestIs = (kind: "stage" | "gate", state: Step["state"]) => {
    const changed = structuredClone(report);
    const run = changed.assets.find(({ id }) => id === "lantern")?.runs.at(-1);
    for (const step of run?.steps ?? []) if (step.kind === kind) step.state = state;
    return changed;
  };
  const seenIn = (changed: StepsReport, asset: string) => {
    const nodes = workflowGraph(changed, WITH_A_GATE).nodes.filter(
      ({ stage, gate }) => stage === PICTURE_STAGE || gate,
    );
    const strip = boardOf(changed).assets.find((row) => row.asset === asset)?.strip;
    return [...nodes.map(({ assets }) => assets.find((each) => each.asset === asset)?.state), strip?.[0]?.state];
  };
  const countsIn = (changed: StepsReport) => {
    const { paths: found, answers } = pathsOf(changed);
    const { "waiting-for-you": waiting, blocked, running, failed } = found[0]?.steps[0]?.counts ?? {};
    return { waiting, blocked, running, failed, answers: [answers.waitingForYou, answers.failed] };
  };

  test("a newer run that is running shows as running, and the gate still waits", () => {
    const changed = newestIs("stage", "running");
    assert.deepEqual(seenIn(changed, "lantern"), ["running", WAITS, "running"]);
    assert.equal(countsIn(changed).running, 1);
  });

  test("a newer run that failed shows as failed, and the gate still waits", () => {
    assert.deepEqual(seenIn(report, "oil-lamp"), ["failed", WAITS, "failed"]);
  });

  test("a newer check that did not pass is still counted as failed", () => {
    const failed = countsIn(report).answers[1] ?? 0;
    const changed = newestIs("gate", "failed");
    assert.equal(countsIn(changed).answers[1], failed + 1);
    assert.deepEqual(seenIn(changed, "lantern"), ["done", WAITS, "failed"]);
  });

  test("the step of the board counts the kept version as waiting, not as blocked", () => {
    assert.deepEqual(countsIn(report), { waiting: 3, blocked: 0, running: 0, failed: 1, answers: [4, 1] });
  });

  test("an asset whose kept version waits is neither finished nor blocked", () => {
    const finishedIn = (changed: StepsReport) => pathsOf(changed).answers.finished.shown.map(({ asset }) => asset);
    assert.ok(!finishedIn(report).includes("lantern"));
    const blocked = pathsOf(report).answers.blocked;
    assert.deepEqual(pathsOf(newestIs("stage", "stopped")).answers.blocked, blocked);
  });

  test("the strip names the round that waits, so the page puts it on the kept version", () => {
    const { strip } = boardOf(report).assets.find(({ asset }) => asset === "lantern") ?? {};
    assert.deepEqual(strip, [{ step: PICTURE_STAGE, state: WAITS, round: "r2" }]);
  });
});

test("a replaced version can still be approved or sent back", async () => {
  const world = storeWithReplacedVersions();
  const config = configOf(world);
  await stageReview(config, { asset: "lantern", round: "r3", stage: PICTURE_STAGE, decision: "approved" });
  await stageReview(config, { asset: "lantern", round: "r4", stage: PICTURE_STAGE, decision: "redo", comment: "flat" });
  assert.deepEqual(statesOf(config, "lantern"), [
    "redo asked",
    "replaced by Version 5",
    "approved",
    "redo asked",
    "approved",
  ]);
});

test("a newer version replaces nothing until it has a result", () => {
  const world = makeWorld();
  const config = configOf(world);
  draw(world, 1, ["lantern"]);
  const next = batch(
    world,
    "draw-2",
    ["lantern"],
    [stage(PICTURE_STAGE, { gate: "owner", params: { seed: 2, files: ["concept.png"] } })],
  );
  addBatch(world, { ...next, round: "r2" });
  assert.deepEqual([asked(config), leftOut(config)], [["lantern r1"], []], "queued");
  cli(world, "run");
  assert.deepEqual([asked(config), leftOut(config)], [["lantern r2"], ["lantern 1 by 2"]], "drawn");
  const file = join(world.store, "lantern", "manifest.json");
  const manifest = readManifestJson(world, "lantern");
  const second = manifest.rounds.r2?.stages[PICTURE_STAGE];
  for (const ended of [
    { state: "failed", error: "out of memory" },
    { state: "stopped", stop: { reason: "stopped by a person", at: new Date().toISOString() } },
  ]) {
    Object.assign(second ?? {}, { outputs: {} }, ended);
    writeFileSync(file, JSON.stringify(manifest));
    assert.deepEqual([asked(config), leftOut(config)], [["lantern r1"], []], ended.state);
  }
});

test("replacing a version passes no gate: the next step still needs the approval of its own version", () => {
  const world = makeWorld();
  const files = { params: { files: ["concept.png"] } };
  const twoSteps = [stage(PICTURE_STAGE, { gate: "owner", ...files }), stage("poster", { needs: [PICTURE_STAGE] })];
  for (const n of [1, 2]) {
    const seeded = { id: "lantern", kind: "prop", params: { [PICTURE_STAGE]: { seed: n } } };
    addBatch(world, batch(world, `draw-${n}`, [seeded], twoSteps, { round: `r${n}` }));
  }
  cli(world, "run");
  const config = configOf(world);
  assert.deepEqual([asked(config), leftOut(config)], [["lantern r2"], ["lantern 1 by 2"]]);
  decide(world, "lantern", 2, "approved");
  cli(world, "run");
  const { rounds } = readManifestJson(world, "lantern");
  assert.equal(rounds.r2?.stages.poster?.state, "checked");
  assert.equal(rounds.r1?.stages.poster, undefined);
});

test("a newer version replaces the picture before it, also when a later step of its own failed", () => {
  const world = makeWorld();
  const drawn = stage(PICTURE_STAGE, { gate: "owner", params: { files: ["concept.png"] } });
  const poster = (seed: number) => stage("poster", { needs: [PICTURE_STAGE], params: { seed, fail: "out of memory" } });
  for (const n of [1, 2]) {
    const seeded = { id: "lantern", kind: "prop", params: { [PICTURE_STAGE]: { seed: n } } };
    addBatch(world, batch(world, `draw-${n}`, [seeded], [drawn, poster(n)], { round: `r${n}` }));
  }
  cli(world, "run");
  const config = configOf(world);
  decide(world, "lantern", 2, "approved");
  cli(world, "run");
  assert.equal(readManifestJson(world, "lantern").rounds.r2?.stages.poster?.state, "failed");
  assert.deepEqual([asked(config), leftOut(config)], [[], ["lantern 1 by 2"]]);
});

test("a newer version replaces nothing with an earlier step alone: the older result asks until its own is made", () => {
  const world = makeWorld();
  const drawn = stage(PICTURE_STAGE, { params: { files: ["concept.png"] } });
  const poster = (params: object) =>
    stage("poster", { needs: [PICTURE_STAGE], gate: "owner", params: { files: ["poster.png"], ...params } });
  const add = (n: number, params: object) => {
    const seeded = { id: "lantern", kind: "prop", params: { [PICTURE_STAGE]: { seed: n } } };
    addBatch(world, batch(world, `draw-${n}`, [seeded], [drawn, poster(params)], { round: `r${n}` }));
    cli(world, "run");
  };
  add(1, {});
  add(2, { fail: "out of memory" });
  const config = configOf(world);
  assert.deepEqual([asked(config), leftOut(config)], [["lantern r1"], []]);
  assert.deepEqual(statesOf(config, "lantern"), ["checked", "failed"]);
  assert.equal(status(config).waiting.length, 1);
  add(3, { seed: 3 });
  assert.deepEqual([asked(config), leftOut(config)], [["lantern r3"], ["lantern 1 by 3"]]);
});

test("a newer picture that waits asks before a later step of the older version", () => {
  const world = makeWorld();
  const drawn = stage(PICTURE_STAGE, { gate: "owner", params: { files: ["concept.png"] } });
  const poster = stage("poster", { needs: [PICTURE_STAGE], gate: "owner", params: { files: ["poster.png"] } });
  const add = (n: number) => {
    const seeded = { id: "lantern", kind: "prop", params: { [PICTURE_STAGE]: { seed: n } } };
    addBatch(world, batch(world, `draw-${n}`, [seeded], [drawn, poster], { round: `r${n}` }));
    cli(world, "run");
  };
  add(1);
  decide(world, "lantern", 1, "approved");
  cli(world, "run");
  const config = configOf(world);
  assert.deepEqual([asked(config), leftOut(config)], [["lantern r1"], []]);
  add(2);
  assert.deepEqual([asked(config), leftOut(config)], [["lantern r2"], ["lantern 1 by 2"]]);
  assert.deepEqual(statesOf(config, "lantern"), ["replaced by Version 2", "checked"]);
});

test("a stopped batch asks nothing, and its undecided result replaces nothing", () => {
  const world = makeWorld();
  draw(world, 1, ["lantern"]);
  draw(world, 2, ["lantern"]);
  const config = configOf(world);
  const set = (version: number, state: "stopped" | "done") => {
    const file = join(world.store, "_pipeline", "queue", `draw-${version}.json`);
    const { stop: _, ...entry } = JSON.parse(readFileSync(file, "utf8"));
    const stop = { reason: "stopped by a person", at: new Date().toISOString() };
    writeFileSync(file, JSON.stringify({ ...entry, state, ...(state === "stopped" ? { stop } : {}) }));
  };
  set(1, "stopped");
  assert.deepEqual([asked(config), leftOut(config)], [["lantern r2"], []], "the older one stopped");
  set(1, "done");
  set(2, "stopped");
  assert.deepEqual([asked(config), leftOut(config)], [["lantern r1"], []], "the newer one stopped");
  assert.deepEqual(statesOf(config, "lantern"), ["checked", "checked"]);
  decide(world, "lantern", 2, "approved");
  assert.deepEqual([asked(config), leftOut(config)], [[], ["lantern 1 by 2"]], "the newer one approved");
});

test("the undecided result of a batch that is refused now replaces nothing", () => {
  const world = makeWorld();
  draw(world, 1, ["lantern"]);
  draw(world, 2, ["lantern"]);
  const file = join(world.store, "_pipeline", "queue", "draw-2.json");
  const entry = JSON.parse(readFileSync(file, "utf8"));
  const stages = entry.batch.stages.map((each: object) => ({ ...each, placement: "rented" }));
  writeFileSync(file, JSON.stringify({ ...entry, batch: { ...entry.batch, stages } }));
  const config = configOf(world);
  assert.equal(steps(config).assets[0]?.runs.at(-1)?.state, "refused");
  assert.deepEqual([asked(config), leftOut(config)], [["lantern r1"], []]);
  assert.deepEqual(statesOf(config, "lantern"), ["checked", "checked"]);
});

test("a picture and a model of one batch are two decisions everywhere, and a new picture replaces no model", () => {
  const world = makeWorld();
  const config = configOf(world);
  const drawn = stage(PICTURE_STAGE, { gate: "owner", params: { files: ["concept.png"] } });
  const shaped = stage("shape", { gate: "owner", params: { files: ["shape.glb"] } });
  addBatch(world, batch(world, "draw-1", ["lantern"], [drawn, shaped]));
  cli(world, "run");
  assert.deepEqual(asked(config).toSorted(), ["lantern r1", "lantern r1"]);
  const { menu, page, status: listed, gates } = waitingEverywhere(config);
  assert.deepEqual([menu, page, listed, gates], [2, 2, 2, 2]);
  draw(world, 2, ["lantern"]);
  assert.deepEqual([asked(config).toSorted(), leftOut(config)], [["lantern r1", "lantern r2"], ["lantern 1 by 2"]]);
  assert.deepEqual(statesOf(config, "lantern"), ["checked", "checked"]);
});

test("a step that a newer version keeps from an older one still asks for its approval", () => {
  const world = makeWorld();
  const drawn = stage(PICTURE_STAGE, { gate: "owner", params: { files: ["concept.png"] } });
  const poster = (seed: number) => stage("poster", { needs: [PICTURE_STAGE], params: { seed, files: ["poster.png"] } });
  addBatch(world, batch(world, "draw-1", ["lantern"], [{ ...drawn, gate: "checks" }, poster(1)]));
  cli(world, "run");
  addBatch(world, batch(world, "draw-2", ["lantern"], [{ ...drawn, gate: "checks" }, poster(2)], { round: "r2" }));
  cli(world, "run");
  addBatch(world, batch(world, "draw-3", ["lantern"], [drawn]));
  cli(world, "run");
  const config = configOf(world);
  assert.deepEqual(statesOf(config, "lantern"), ["checked", "checked"]);
  assert.deepEqual([asked(config), leftOut(config)], [["lantern r1"], []]);
});
