import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, describe, test } from "node:test";
import { addBatch, batch, cli, makeWorld, readManifestJson, review, stage } from "../../core/test/runner/support.ts";
import type { World } from "../../core/test/runner/support.ts";
import { approvalCount } from "../../core/src/adapters.ts";
import { FINAL_MODELS, FINAL_STAGE, finalReport } from "../../core/src/final.ts";
import { readReviews } from "../../core/src/runner/plan.ts";
import { ROUTES, type Scope } from "../src/api.ts";
import { assetList } from "../src/asset-list.ts";
import type { Config } from "../src/config.ts";
import { inbox } from "../src/inbox.ts";
import { gatesWaiting } from "../src/pictures.ts";
import { paths, status } from "../src/status.ts";
import { steps, workflow } from "../src/steps.ts";
import { answer, lines, refusal, shownNow, snapshot } from "./command-support.ts";
import { configFileOf, configOf } from "./replaced-store.ts";

const PICTURE = ["concept"];
const TO_THE_CUTOUT = [...PICTURE, "views", "cutout"];
const TO_THE_GAME_MODEL = [...TO_THE_CUTOUT, "shape", "texture", "game"];
const FILES: Record<string, string> = { shape: "try-1.glb", texture: "textured.glb", game: "game.glb" };
const TO_THE_TEXTURE = [...TO_THE_CUTOUT, "shape", "winner", "texture"];
const ASKED = ["concept", "game"];
const ASKED_BY_OLD_BATCHES = [...ASKED, "cutout", "winner"];

const line = (stages: string[], seed: number, asked: string[]) =>
  stages.map((name, index) =>
    stage(name, {
      gate: asked.includes(name) ? "owner" : "checks",
      needs: index ? [stages[index - 1] as string] : [],
      params: { seed, files: [FILES[name] ?? `${name}.png`] },
    }),
  );

function make(world: World, asset: string, version: number, stages: string[], asked = ASKED) {
  const added = addBatch(
    world,
    batch(world, `${asset}-${version}`, [asset], line(stages, version, asked), { round: `r${version}` }),
  );
  assert.equal(added.code, 0, added.stderr);
  cli(world, "run");
}

function say(world: World, asset: string, version: number, step: string, decision: "approved" | "redo" = "approved") {
  const round = `r${version}`;
  const outputs = readManifestJson(world, asset).rounds[round]?.stages[step]?.outputs ?? {};
  review(world, [{ asset, round, stage: step, decision, outputs, comment: decision === "redo" ? "wider" : "" }]);
  cli(world, "run");
}

const scopeOf = (config: Config) => ({ config, dashboard: { title: "Demo", projects: [config] }, env: {} }) as Scope;
const asked = (config: Config) =>
  inbox(config)
    .groups.flatMap(({ items }) => items.map(({ asset, round, stage: at }) => `${asset} ${round} ${at}`))
    .toSorted();
const settled = (config: Config) =>
  inbox(config)
    .replaced.map(({ asset, version, why }) => `${asset} ${version}: ${why}`)
    .toSorted();

function counts(config: Config) {
  const { waiting } = status(config);
  return {
    menu: ROUTES["GET /api/summary"](scopeOf(config)).counts.review,
    page: asked(config).length,
    status: waiting.length,
    gates: gatesWaiting(config, { waiting }).flatMap((gate) => gate.waiting).length,
    paths: paths(config).answers.waitingForYou,
  };
}
const all = (count: number) => ({ menu: count, page: count, status: count, gates: count, paths: count });
const assetsAsking = (config: Config) => ({
  cards: assetList(config).filter(({ state }) => state === "waiting-for-you").length,
  positions: workflow(config).assets.filter(({ status: at }) => at === "waits-on-user").length,
});

describe("an asset asks for its picture, then for its 3D result, and for nothing between", () => {
  let world: World;
  let config: Config;
  before(() => {
    world = makeWorld();
    config = configOf(world);
    make(world, "lantern", 1, TO_THE_GAME_MODEL);
  });

  test("the picture first", () => {
    assert.deepEqual(asked(config), ["lantern r1 concept"]);
    assert.deepEqual(counts(config), all(1));
  });

  test("then the game model", () => {
    say(world, "lantern", 1, "concept");
    assert.deepEqual(asked(config), ["lantern r1 game"]);
    assert.deepEqual(counts(config), all(1));
    assert.deepEqual(assetsAsking(config), { cards: 1, positions: 1 });
  });

  test("then nothing", () => {
    say(world, "lantern", 1, "game");
    assert.deepEqual([asked(config), settled(config)], [[], []]);
    assert.deepEqual(counts(config), all(0));
    assert.deepEqual(assetsAsking(config), { cards: 0, positions: 0 });
  });
});

test("the 3D approval of a version settles every older waiting picture, and writes one entry", () => {
  const world = makeWorld();
  const config = configOf(world);
  for (const version of [1, 2]) make(world, "anvil", version, PICTURE);
  make(world, "anvil", 3, TO_THE_GAME_MODEL);
  assert.deepEqual(asked(config), ["anvil r3 concept"]);
  const manifest = () => readManifestJson(world, "anvil").rounds;
  addBatch(
    world,
    batch(world, "anvil-3-model", ["anvil"], [stage("game", { params: { files: ["game.glb"] } })], { round: "r3-1" }),
  );
  cli(world, "run");
  review(world, [
    {
      asset: "anvil",
      round: "r3-1",
      stage: "game",
      decision: "approved",
      outputs: manifest()["r3-1"]?.stages.game?.outputs ?? {},
    },
  ]);
  cli(world, "run");
  const versions = ROUTES["GET /api/asset-versions"](scopeOf(config), { asset: "anvil" }).versions;
  assert.equal(versions.find(({ state }) => state === "approved")?.version, 3);

  assert.deepEqual(asked(config), []);
  assert.deepEqual(
    settled(config),
    [1, 2, 3].map((version) => `anvil ${version}: covered by the 3D approval of Version 3`),
  );
  assert.deepEqual(counts(config), all(0));
  for (const round of ["r1", "r2", "r3"]) assert.equal(manifest()[round]?.stages.concept?.state, "checked");
  assert.deepEqual(
    readReviews(world.store).map(({ stage: at }) => at),
    ["game"],
  );
  assert.equal(approvalCount(world.store), 1);
});

test("an old store opens unchanged, and its waiting steps between the two decisions no longer ask", () => {
  const world = makeWorld();
  const config = configOf(world);
  const at = { world, config: configFileOf(world) };
  make(world, "oil-lamp", 1, TO_THE_CUTOUT, ASKED_BY_OLD_BATCHES);
  for (const step of ["concept", "views", "cutout"]) say(world, "oil-lamp", 1, step);
  make(world, "kettle", 1, TO_THE_CUTOUT, ASKED_BY_OLD_BATCHES);
  say(world, "kettle", 1, "concept");
  make(world, "anvil", 1, TO_THE_TEXTURE, ASKED_BY_OLD_BATCHES);
  for (const step of ["concept", "cutout"]) say(world, "anvil", 1, step);
  const stored = snapshot(world.store);
  const gateOf = (asset: string, step: string) =>
    steps(config)
      .assets.find(({ id }) => id === asset)
      ?.runs[0]?.steps.find((each) => each.kind === "gate" && each.stage === step);

  assert.deepEqual([asked(config), counts(config)], [[], all(0)]);
  answer(at, "status");
  answer(at, "gate", "list");
  const plan = cli(world, "run", "--dry-run");
  assert.equal(plan.code, 0, plan.stderr);

  for (const step of ["views", "cutout"])
    assert.deepEqual(
      gateOf("oil-lamp", step)?.decisions.map(({ decision, by }) => [decision, by]),
      [["approved", "owner"]],
    );
  assert.equal(gateOf("oil-lamp", "cutout")?.detail, "approved");
  assert.deepEqual(settled(config), [
    "anvil 1: nothing asked, not continued",
    "kettle 1: nothing asked, not continued",
  ]);
  assert.deepEqual(
    [gateOf("kettle", "cutout"), gateOf("anvil", "winner")].map((gate) => gate?.gate),
    ["owner", "owner"],
  );
  assert.deepEqual(snapshot(world.store), stored);
});

describe("a redo of the 3D result says whether the picture or the model is wrong", () => {
  const PICTURE_AND_MODEL = ["concept", "game"];
  const waitingForThe3dResult = () => {
    const world = makeWorld();
    const spec = batch(
      world,
      "lantern-1",
      ["lantern"],
      [
        stage("concept", { gate: "owner", params: { files: ["concept.png"] } }),
        stage("game", { params: { files: ["game.glb"] } }),
      ],
    );
    addBatch(world, spec);
    cli(world, "run");
    return { world, config: configFileOf(world) };
  };
  const states = (world: World) =>
    Object.fromEntries(
      Object.entries(readManifestJson(world, "lantern").rounds).map(([round, { stages }]) => [
        round,
        PICTURE_AND_MODEL.map((name) => stages[name]?.state),
      ]),
    );
  const redo = (at: { world: World; config: string }, what: string) => {
    const shown = shownNow(at, "lantern", what === "model" ? "game" : "concept");
    answer(at, "review", "redo", "lantern", "--what", what, ...shown, "--comment", "a wider base");
    cli(at.world, "run");
  };

  test("the model alone: the picture waits as it did, and nothing is approved", () => {
    const at = waitingForThe3dResult();
    redo(at, "model");
    assert.deepEqual(states(at.world), { r1: ["checked", "redo"], "r1-2": [undefined, "checked"] });
  });

  test("the picture: a new one is drawn", () => {
    const at = waitingForThe3dResult();
    redo(at, "picture");
    assert.deepEqual(states(at.world), { r1: ["redo", "checked"], "r1-2": ["checked", undefined] });
  });

  test("another word, or no step at all, is refused in one line and records nothing", () => {
    const at = waitingForThe3dResult();
    const stored = snapshot(at.world.store);
    const send = (...more: string[]) => refusal(at, "review", "redo", "lantern", ...more, "--comment", "flat").error;
    assert.match(send("--what", "texture"), /--what takes picture or model/);
    assert.match(send(), /name the round and the stage, or --what picture or model/);
    assert.deepEqual(snapshot(at.world.store), stored);
  });
});

test("one number everywhere: replaced, covered, failed and QA steps count for nobody", () => {
  const world = makeWorld();
  const config = configOf(world);
  const drawn = (version: number, more: object = {}) =>
    stage("concept", { gate: "owner", params: { seed: version, files: ["concept.png"], ...more } });
  const queue = (asset: string, version: number, stages: Parameters<typeof batch>[3]) => {
    const added = addBatch(world, batch(world, `${asset}-${version}`, [asset], stages, { round: `r${version}` }));
    assert.equal(added.code, 0, added.stderr);
    cli(world, "run");
  };
  for (const version of [1, 2]) queue("replaced", version, [drawn(version)]);
  queue("covered", 1, [drawn(1), stage("game", { params: { files: ["game.glb"] } })]);
  say(world, "covered", 1, "game");
  queue("failed", 1, [drawn(1)]);
  queue("failed", 2, [drawn(2, { fail: "out of memory" })]);
  queue("checked", 1, [stage("sheet", { gate: "qa", params: { files: ["sheet.png"] } })]);

  assert.deepEqual(settled(config), [
    "covered 1: covered by the 3D approval of Version 1",
    "replaced 1: replaced by Version 2",
  ]);
  const { waiting } = status(config);
  const mine = waiting.filter((each) => each.for === "you");
  assert.deepEqual(mine.map(({ asset, round }) => `${asset} ${round}`).toSorted(), ["failed r1", "replaced r2"]);
  assert.deepEqual(
    waiting.filter((each) => each.for !== "you").map(({ asset, what }) => [asset, what]),
    [["checked", "pass or fail QA"]],
  );
  const { menu, paths: shown } = counts(config);
  assert.deepEqual([menu, inbox(config).total, shown], [2, 2, 2]);
  assert.deepEqual(asked(config), ["checked r1 sheet", "failed r1 concept", "replaced r2 concept"]);
});

describe("a 3D stage whose own gate is its checks asks nobody", () => {
  const DENSE = ["alpha-seed-1", "alpha-seed-2", "beta-seed-1"];
  const dense = (needs: string[]) => DENSE.map((name) => stage(name, { needs, params: { files: [`${name}.glb`] } }));
  const drawn = stage("concept", { gate: "owner", params: { files: ["concept.png"] } });
  const game = stage("game", { gate: "owner", needs: ["concept"], params: { files: ["game.glb"] } });
  const run = (world: World, name: string, stages: Parameters<typeof batch>[3]) => {
    const added = addBatch(world, batch(world, name, ["kettle"], stages));
    assert.equal(added.code, 0, added.stderr);
    cli(world, "run");
  };

  test("several dense models and no game: only the picture asks, then nothing does", () => {
    const world = makeWorld();
    const config = configOf(world);
    run(world, "dense", [drawn, ...dense(["concept"])]);
    assert.deepEqual(asked(config), ["kettle r1 concept"]);
    say(world, "kettle", 1, "concept");

    assert.deepEqual([asked(config), counts(config)], [[], all(0)]);
    assert.deepEqual(assetsAsking(config), { cards: 0, positions: 0 });
    const last = steps(config).assets[0]?.runs[0]?.steps.findLast((step) => step.kind === "gate");
    assert.deepEqual([last?.stage, last?.state, last?.detail], [DENSE.at(-1), "done", "not asked: checks only"]);
  });

  test("dense models made after the game: the game still asks", () => {
    const world = makeWorld();
    const config = configOf(world);
    run(world, "whole", [drawn, game, ...dense(["concept"])]);
    say(world, "kettle", 1, "concept");
    assert.deepEqual(asked(config), ["kettle r1 game"]);
  });
});

test("the 3D decision shows the checks of the steps nobody was asked about, each under its step", () => {
  const world = makeWorld();
  const config = configOf(world);
  make(world, "lantern", 1, TO_THE_GAME_MODEL);
  say(world, "lantern", 1, "concept");
  const file = join(world.store, "lantern", "manifest.json");
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  const passed = (name: string) => [{ name, passed: true, value: 1, limit: 2, message: "" }];
  manifest.rounds.r1.stages.concept.checks = passed("framing");
  manifest.rounds.r1.stages.cutout.checks = passed("stray islands");
  manifest.rounds.r1.stages.game.checks = passed("triangles");
  writeFileSync(file, JSON.stringify(manifest));

  const checksOf = (name: string) =>
    steps(config)
      .assets[0]?.runs[0]?.steps.find((step) => step.kind === "gate" && step.stage === name)
      ?.checks.map((check) => check.name);

  assert.deepEqual(checksOf("game"), ["cutout: stray islands", "triangles"]);
  assert.deepEqual(checksOf("concept"), ["framing"]);
});

test("the final report names nobody as the reviewer of an image that a 3D approval covers", () => {
  const world = makeWorld();
  const [model] = Object.keys(FINAL_MODELS);
  const drawn = stage(FINAL_STAGE, { gate: "owner", params: { files: ["final.png"], model } });
  const asset = { id: "lantern", kind: "prop", params: { [FINAL_STAGE]: { model } } };
  const added = addBatch(
    world,
    batch(world, "lantern-1", [asset], [drawn, stage("game", { params: { files: ["game.glb"] } })]),
  );
  assert.equal(added.code, 0, added.stderr);
  cli(world, "run");

  say(world, "lantern", 1, "game");

  assert.deepEqual(settled(configOf(world)), ["lantern 1: covered by the 3D approval of Version 1"]);
  assert.deepEqual(
    finalReport(world.store, "lantern-1").images.map(({ reviewed_by }) => reviewed_by),
    [null],
  );
});

describe("a redo of the picture sends back the one that Review asks about", () => {
  const redo = (world: World, comment: string) =>
    answer(
      { world, config: configFileOf(world) },
      "review",
      "redo",
      "lantern",
      "--what",
      "picture",
      ...shownNow({ world, config: configFileOf(world) }, "lantern", "concept"),
      "--comment",
      comment,
    );

  test("also the second time", () => {
    const world = makeWorld();
    const config = configOf(world);
    make(world, "lantern", 1, PICTURE);
    for (const [comment, round] of [
      ["wider", "r1-2"],
      ["taller", "r1-3"],
    ] as const) {
      redo(world, comment);
      cli(world, "run");
      assert.deepEqual(asked(config), [`lantern ${round} concept`]);
    }
  });

  test("also when it is newer than the last model", () => {
    const world = makeWorld();
    const config = configOf(world);
    make(world, "lantern", 1, TO_THE_GAME_MODEL);
    say(world, "lantern", 1, "concept");
    make(world, "lantern", 2, PICTURE);
    assert.deepEqual(asked(config), ["lantern r1 game", "lantern r2 concept"]);
    redo(world, "wider");

    assert.deepEqual(
      readReviews(world.store).map(({ round, stage: at, decision }) => `${round} ${at} ${decision}`),
      ["r1 concept approved", "r2 concept redo"],
    );
  });
});

describe("beside other gates", () => {
  const drawn = (gate: "owner" | "checks" = "owner") => stage("concept", { gate, params: { files: ["concept.png"] } });
  const model = (name: string, gate: "owner" | "checks" | "qa", needs: string[] = []) =>
    stage(name, { gate, needs, params: { files: [`${name}.glb`] } });
  const storeWith = (stages: Parameters<typeof batch>[3]) => {
    const world = makeWorld();
    const added = addBatch(world, batch(world, "kettle-1", ["kettle"], stages));
    assert.equal(added.code, 0, added.stderr);
    cli(world, "run");
    return world;
  };
  const picture = (name: string, file: string, gate: "owner" | "checks" = "owner", needs: string[] = []) =>
    stage(name, { gate, needs, params: { files: [file] } });
  const olderVersion = [picture("concept", "one.png")];
  const joinsTheOlderOne = [
    picture("concept", "one.png", "checks"),
    picture("final", "final.png", "owner", ["concept"]),
  ];
  const game = model("game", "owner");
  const designs = stage("preview", { gate: "owner", params: { files: ["design-1.png", "design-2.png"] } });

  for (const [how, before, approved, later, asks] of [
    ["in its version", [[drawn(), game]], "r1", [picture("final", "final.png")], "kettle r1 final"],
    ["in its version, beside designs nobody picked", [[designs, game]], "r1", [drawn()], "kettle r1 concept"],
    [
      "in an older version, the newer one with an undecided picture",
      [olderVersion, [picture("concept", "two.png"), game]],
      "r1-2",
      joinsTheOlderOne,
      "kettle r1 final",
    ],
    [
      "in an older version, the newer one with the same step",
      [
        olderVersion,
        [picture("concept", "two.png", "checks"), picture("final", "two-final.png", "checks", ["concept"]), game],
      ],
      "r1-2",
      joinsTheOlderOne,
      "kettle r1 final",
    ],
  ] as const) {
    test(`a picture drawn after the approved 3D result still asks: ${how}`, () => {
      const world = makeWorld();
      const run = (name: string, stages: Parameters<typeof batch>[3]) => {
        assert.equal(addBatch(world, batch(world, name, ["kettle"], stages)).code, 0);
        cli(world, "run");
      };
      for (const [index, stages] of before.entries()) run(`kettle-${index + 1}`, [...stages]);
      run("kettle-later", [...later]);
      const outputs = readManifestJson(world, "kettle").rounds[approved]?.stages.game?.outputs ?? {};
      assert.equal(Object.keys(outputs).length, 1);
      review(world, [{ asset: "kettle", round: approved, stage: "game", decision: "approved", outputs }]);
      cli(world, "run");
      assert.deepEqual(asked(configOf(world)), [asks]);
    });
  }

  test("the picture to send back is the one drawn after the approved 3D result, not the designs nobody picked", () => {
    const world = storeWith([designs, game]);
    const approve = (stageName: string) => {
      const outputs = readManifestJson(world, "kettle").rounds.r1?.stages[stageName]?.outputs ?? {};
      assert.ok(Object.keys(outputs).length > 0);
      review(world, [{ asset: "kettle", round: "r1", stage: stageName, decision: "approved", outputs }]);
      cli(world, "run");
    };
    approve("game");
    assert.equal(addBatch(world, batch(world, "kettle-later", ["kettle"], [drawn()])).code, 0);
    cli(world, "run");
    approve("concept");
    assert.deepEqual(sentBack(world, "picture"), ["concept"]);
  });

  const sentBack = (world: World, what: "picture" | "model") => {
    const at = { world, config: configFileOf(world) };
    const shown = shownNow(at, "kettle", what === "model" ? "game" : "concept");
    answer(at, "review", "redo", "kettle", "--what", what, ...shown, "--comment", "wider");
    return readReviews(world.store)
      .filter(({ decision }) => decision === "redo")
      .map((entry) => entry.stage);
  };

  test("a redo of the picture or the model never sends back a step that waits for QA", () => {
    const qaViews = stage("views", { gate: "qa", params: { files: ["back.png"] } });
    const pictures = storeWith([drawn(), qaViews]);
    say(pictures, "kettle", 1, "concept");
    assert.deepEqual(sentBack(pictures, "picture"), ["concept"]);

    assert.deepEqual(sentBack(storeWith([model("texture", "qa"), model("game", "owner")]), "model"), ["game"]);
  });

  test("a redo of the picture finds one that its batch asks nobody about", () => {
    assert.deepEqual(sentBack(storeWith([drawn("checks"), model("game", "owner")]), "picture"), ["concept"]);
  });

  test("a redo of the picture stays in the newest version, and takes no sheet that waits for QA", () => {
    const world = storeWith([drawn()]);
    say(world, "kettle", 1, "concept");
    const again = [drawn("checks"), model("game", "owner")].map((each) => ({
      ...each,
      params: { ...each.params, seed: 2 },
    }));
    addBatch(world, batch(world, "kettle-2", ["kettle"], again, { round: "r2" }));
    cli(world, "run");
    sentBack(world, "picture");
    assert.deepEqual(readReviews(world.store).at(-1)?.round, "r2");

    const sheet = stage("sheet", { gate: "qa", params: { files: ["sheet.png"] } });
    assert.deepEqual(sentBack(storeWith([drawn("checks"), sheet, model("game", "owner")]), "picture"), ["concept"]);
  });

  test("a version keeps its 3D result while its picture is made again", () => {
    const dense = model("dense", "checks", ["concept"]);
    const world = storeWith([drawn(), model("game", "owner", ["concept"]), dense]);
    say(world, "kettle", 1, "concept");
    say(world, "kettle", 1, "game");
    const concept = readManifestJson(world, "kettle").rounds.r1?.stages.concept?.outputs ?? {};
    review(world, [{ asset: "kettle", stage: "concept", decision: "redo", outputs: concept, comment: "wider" }]);

    assert.deepEqual(sentBack(world, "model"), ["concept", "game"]);
  });

  test("the 3D approval covers the picture also when a render or a checked model follows the model", () => {
    const render = stage("render", { needs: ["game"], params: { files: ["render.png"] } });
    for (const [result, stages] of [
      ["game", [drawn(), model("game", "owner"), render]],
      ["texture", [drawn(), model("texture", "owner"), model("game", "checks", ["texture"])]],
    ] as const) {
      const world = storeWith([...stages]);
      assert.deepEqual(asked(configOf(world)), [`kettle r1 ${result}`]);
      say(world, "kettle", 1, result);
      assert.deepEqual(asked(configOf(world)), []);
      assert.deepEqual(settled(configOf(world)), ["kettle 1: covered by the 3D approval of Version 1"]);
    }
  });

  test("a model that waits for QA does not read as checked only", () => {
    const gate = steps(configOf(storeWith([model("game", "qa")]))).assets[0]?.runs[0]?.steps.at(-1);
    assert.deepEqual([gate?.gate, gate?.detail], ["qa", "waits for a QA review"]);
  });
});

test("a batch that is refused now changes no answer: status and the version line still agree", () => {
  const world = makeWorld();
  const made = (name: string, gates: Record<string, "owner" | "checks">) =>
    addBatch(
      world,
      batch(
        world,
        name,
        ["kettle"],
        Object.entries(gates).map(([step, gate]) =>
          stage(step, { gate, params: { files: [step === "concept" ? "concept.png" : `${step}.glb`] } }),
        ),
      ),
    );
  assert.equal(made("b0", { concept: "owner" }).code, 0);
  cli(world, "run");
  assert.equal(made("b1", { concept: "checks", game: "owner", extra: "checks" }).code, 0);
  cli(world, "run");
  assert.equal(made("b2", { concept: "checks", game: "checks", lod: "checks" }).code, 0);
  cli(world, "run");
  say(world, "kettle", 1, "game");
  const at = { world, config: configFileOf(world) };
  const line = () => lines(at, "asset", "versions", "kettle");
  const before = line();
  assert.match(before, /^ *1 .* approved /m);

  const file = join(world.store, "_pipeline", "queue", "b1.json");
  const entry = JSON.parse(readFileSync(file, "utf8"));
  entry.batch.stages.at(-1).placement = "rented";
  writeFileSync(file, JSON.stringify(entry));

  assert.equal(line(), before);
  assert.deepEqual(answer<{ waiting: unknown[] }>(at, "status").waiting, []);
});
