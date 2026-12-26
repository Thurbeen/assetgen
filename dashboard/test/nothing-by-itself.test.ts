import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { addBatch, batch, cli, makeWorld, readManifestJson, review, stage } from "../../core/test/runner/support.ts";
import { queueShapeTries } from "../../core/test/rental/shape-tries-fixture.ts";
import type { World } from "../../core/test/runner/support.ts";
import { readReviews } from "../../core/src/runner/plan.ts";
import { queueOnHold } from "../../core/src/runner/hold.ts";
import { readQueue, writeEntry } from "../../core/src/runner/queue.ts";
import { ROUTES, type Scope } from "../src/api.ts";
import type { Config } from "../src/config.ts";
import { inbox } from "../src/inbox.ts";
import { status } from "../src/status.ts";
import { answer, refusal, shownNow, type Side, snapshot, thurcast } from "./command-support.ts";
import { type RunningDashboard, startDashboard } from "./dashboard-server.ts";
import { configFileOf, configOf } from "./replaced-store.ts";

const FILES: Record<string, string[]> = {
  concept: ["concept.png"],
  views: ["back.png"],
  cutout: ["seed-1.cutout.png", "seed-2.cutout.png"],
  shape: ["try-1.glb"],
  winner: ["view-front.png"],
  texture: ["textured.glb"],
  game: ["game.glb"],
};
const line = (stages: string[], owner: string[]) =>
  stages.map((name, index) =>
    stage(name, {
      gate: owner.includes(name) ? "owner" : "checks",
      needs: index ? [stages[index - 1] as string] : [],
      params: { files: FILES[name] },
    }),
  );

function queued(world: World, name: string, asset: string, stages: string[], owner: string[]) {
  const added = addBatch(world, batch(world, name, [asset], line(stages, owner)));
  assert.equal(added.code, 0, added.stderr);
}

function approve(world: World, asset: string, step: string) {
  const outputs = readManifestJson(world, asset).rounds.r1?.stages[step]?.outputs ?? {};
  review(world, [{ asset, stage: step, decision: "approved", outputs }]);
}

const scopeOf = (config: Config) => ({ config, dashboard: { title: "Demo", projects: [config] }, env: {} }) as Scope;
const TAKES_WHAT = { asset: "kettle", id: "kettle", assets: "kettle", a: 1, b: 1, stage: "cutout", round: "r1" };

const stagesMade = (world: World, asset: string) =>
  Object.keys(readManifestJson(world, asset).rounds.r1?.stages ?? {}).toSorted();
const isOfTheOtherBatch = (file: string) => /anvil|_pipeline\/(queue\/other|events|logs|runner)/.test(file);
const holdsTheReviewsGiven = (file: string) => ["lantern/manifest.json", "crate/manifest.json"].includes(file);
const mayChange = (file: string) => isOfTheOtherBatch(file) || holdsTheReviewsGiven(file);
const without = (files: Record<string, string>, isLeftOut: (file: string) => boolean) =>
  Object.fromEntries(Object.entries(files).filter(([file]) => !isLeftOut(file)));

describe("on a store that exists nothing goes on by itself", () => {
  const world = makeWorld();
  let at: Side;
  let config: Config;
  let dashboard: RunningDashboard;

  before(() => {
    queued(world, "kettle-1", "kettle", ["concept", "views", "cutout", "shape"], ["concept", "cutout"]);
    queued(world, "lamp-1", "oil-lamp", ["shape", "winner", "texture"], ["winner"]);
    queued(world, "stool-1", "stool", ["concept", "views", "cutout"], ["views"]);
    queued(world, "vase-1", "vase", ["texture", "game"], ["texture", "game"]);
    queued(world, "lantern-1", "lantern", ["concept"], ["concept"]);
    queued(world, "crate-1", "crate", ["concept"], ["concept"]);
    cli(world, "run");
    approve(world, "kettle", "concept");
    cli(world, "run");
    queueOnHold(world.store, batch(world, "held", ["bench"], line(["concept"], [])), "a held batch");
    config = configOf(world);
    at = { world, config: configFileOf(world) };
  });
  after(() => dashboard?.server.kill());

  test("a read, a report route and a dashboard that starts write nothing", async () => {
    const stored = snapshot(world.store);
    for (const words of [["status"], ["gate", "list"], ["run", "list"], ["batch", "run", "--dry-run"]])
      answer(at, ...words);
    dashboard = await startDashboard(["--config", at.config], { env: { ...process.env } });
    for (const [route, read] of Object.entries(ROUTES).filter(([name]) => name.startsWith("GET "))) {
      try {
        await (read as (scope: Scope, input: object) => unknown)(scopeOf(config), TAKES_WHAT);
      } catch (error) {
        assert.ok(error instanceof Error, route);
      }
      const page = await fetch(`${dashboard.base}${route.slice(4)}?asset=kettle&id=kettle`);
      await page.arrayBuffer();
    }
    assert.deepEqual(snapshot(world.store), stored);
  });

  test("the steps between the two decisions ask nobody, and say how to go on", () => {
    const { groups, replaced } = inbox(config);
    const asked = groups.flatMap(({ items }) => items.map(({ asset, stage: step }) => `${asset} ${step}`));
    assert.deepEqual(asked.toSorted(), ["crate concept", "lantern concept"]);
    assert.deepEqual(replaced.map(({ asset, stage: step, why }) => `${asset} ${step}: ${why}`).toSorted(), [
      "kettle cutout: nothing asked, not continued",
      "oil-lamp winner: nothing asked, not continued",
      "stool views: nothing asked, not continued",
      "vase texture: nothing asked, not continued",
    ]);
    const report = ROUTES["GET /api/steps"](scopeOf(config));
    const next = (asset: string, step: string) =>
      report.assets
        .find(({ id }) => id === asset)
        ?.runs[0]?.steps.find((each) => each.kind === "gate" && each.stage === step)?.notAsked?.next;
    const command = "thurcast review approve";
    assert.equal(
      next("kettle", "cutout"),
      `name batch_b in the dashboard config, then ${command} kettle r1 cutout --seed N --comment "WHY"`,
    );
    assert.equal(next("oil-lamp", "winner"), `${command} oil-lamp r1 winner --try best --comment "WHY"`);
    assert.equal(next("stool", "views"), `${command} stool r1 views --comment "WHY"`);
    const { batches } = answer<{ batches: { name: string; standing: string; reason?: string; next?: string }[] }>(
      at,
      "status",
    );
    const stool = batches.find(({ name }) => name === "stool-1");
    assert.deepEqual(
      { standing: stool?.standing, reason: stool?.reason, next: stool?.next },
      {
        standing: "on hold",
        reason: "nothing asked, not continued",
        next: 'thurcast review approve stool r1 views --comment "WHY"',
      },
    );
  });

  test("a review of something else and a run for another batch leave them as they are", () => {
    approve(world, "lantern", "concept");
    const outputs = readManifestJson(world, "crate").rounds.r1?.stages.concept?.outputs ?? {};
    review(world, [{ asset: "crate", stage: "concept", decision: "redo", outputs, comment: "wider" }]);
    queued(world, "other", "anvil", ["concept"], []);
    const reviews = readReviews(world.store);
    const stored = without(snapshot(world.store), mayChange);

    const plan = answer<{ stages: { batch: string }[] }>(at, "batch", "run", "other", "--dry-run");
    assert.deepEqual(
      plan.stages.map((each) => each.batch),
      ["other"],
    );
    assert.equal(cli(world, "run", "--batch", "other").code, 0);

    assert.deepEqual(stagesMade(world, "anvil"), ["concept"]);
    assert.deepEqual(without(snapshot(world.store), mayChange), stored);
    assert.deepEqual(readReviews(world.store), reviews);
  });

  test("a run for every batch chooses nothing, queues nothing and releases nothing either", () => {
    const before = readQueue(world.store).map(({ batch: { name } }) => name);
    assert.equal(cli(world, "run").code, 0);
    assert.deepEqual(
      readQueue(world.store).map(({ batch: { name } }) => name),
      before,
    );
    assert.equal(readQueue(world.store).find(({ batch: { name } }) => name === "held")?.state, "stopped");
    assert.deepEqual(stagesMade(world, "kettle"), ["concept", "cutout", "views"]);
    assert.deepEqual(stagesMade(world, "oil-lamp"), ["shape", "winner"]);
    assert.deepEqual(stagesMade(world, "stool"), ["concept", "views"]);
    assert.deepEqual(stagesMade(world, "vase"), ["texture"]);
  });
});

describe("an agent that orders the next step by name", () => {
  const world = makeWorld();
  let at: Side;
  let config: Config;
  before(() => {
    queued(world, "stool-1", "stool", ["concept", "views", "cutout", "game"], ["concept", "views", "game"]);
    queued(world, "vase-1", "vase", ["concept"], ["concept"]);
    queued(world, "vase-2", "vase", ["texture", "game"], ["texture", "game"]);
    cli(world, "run");
    approve(world, "stool", "concept");
    cli(world, "run");
    config = configOf(world);
    at = { world, config: configFileOf(world) };
  });
  const last = () => readReviews(world.store).at(-1);
  const asked = () =>
    inbox(config).groups.flatMap(({ items }) => items.map(({ asset, stage: step }) => `${asset} ${step}`));

  test("must say why, and nothing is recorded without it", () => {
    const stored = snapshot(world.store);
    const { code, error } = refusal(at, "review", "approve", "stool", "r1", "views");
    assert.notEqual(code, 0);
    assert.match(error, /--comment/);
    assert.deepEqual(snapshot(world.store), stored);
  });

  test("is recorded under its own name with its reason, never as the owner, and the line goes on", () => {
    const words = ["review", "approve", "stool", "r1", "views", "--comment", "the back matches", "--session", "helper"];
    assert.equal(thurcast(at, ...words).code, 0);
    assert.deepEqual([last()?.by, last()?.comment], ["session helper", "the back matches"]);

    cli(world, "run");
    assert.deepEqual(stagesMade(world, "stool"), ["concept", "cutout", "game", "views"]);
    const gate = ROUTES["GET /api/steps"](scopeOf(config))
      .assets.find(({ id }) => id === "stool")
      ?.runs[0]?.steps.find((step) => step.kind === "gate" && step.stage === "views");
    assert.equal(gate?.detail, "chosen by session helper: the back matches");
    assert.ok(asked().includes("stool game"));
  });

  test("approves no 3D result by it: the picture still asks, then with the last model, which is the person's", () => {
    const go = (step: string, ...more: string[]) =>
      thurcast(at, "review", "approve", "vase", "r1", step, "--comment", "as asked", "--session", "helper", ...more);
    assert.equal(go("texture").code, 0);
    assert.ok(asked().includes("vase concept"));
    cli(world, "run");
    assert.deepEqual(
      asked().filter((each) => each.startsWith("vase")),
      ["vase game"],
    );
    assert.equal(go("game", ...shownNow(at, "vase", "game")).code, 0);
    assert.equal(last()?.by, "owner, through session helper");
    assert.ok(!asked().some((each) => each.startsWith("vase")));
  });
});

describe("an agent's choice loses no question and reads as no approval", () => {
  const agent = "helper";
  const asked = (world: World) =>
    inbox(configOf(world))
      .groups.flatMap(({ items }) => items.map(({ asset, round, stage: step }) => `${asset} ${round} ${step}`))
      .toSorted();
  const choose = (world: World, round: string, step: string) => {
    const at = { world, config: configFileOf(world) };
    const words = ["review", "approve", "kettle", round, step, "--comment", "as ordered", "--session", agent];
    assert.equal(thurcast(at, ...words).code, 0);
  };
  const storeWith = (...batches: Parameters<typeof batch>[3][]) => {
    const world = makeWorld();
    for (const [index, stages] of batches.entries()) {
      const more = { round: `r${index + 1}` };
      assert.equal(addBatch(world, batch(world, `kettle-${index + 1}`, ["kettle"], stages, more)).code, 0);
      cli(world, "run");
    }
    return world;
  };
  const model = (name: string, more: Parameters<typeof stage>[1] = {}) =>
    stage(name, { gate: "owner", params: { files: [`${name}.glb`] }, ...more });

  test("a finished model asks when only a render of it follows", () => {
    const render = stage("render", { gate: "owner", needs: ["game"], params: { files: ["still.png"] } });
    const world = storeWith([model("game"), render]);
    assert.deepEqual(asked(world), ["kettle r1 game"]);
  });

  test("an older result keeps its question until the newer version has one of its own", () => {
    const again = [
      model("texture", { params: { files: ["texture.glb"], seed: 2 } }),
      model("game", { needs: ["texture"] }),
    ];
    const world = storeWith([model("texture")], again);
    assert.deepEqual(asked(world), ["kettle r1 texture"]);
    choose(world, "r2", "texture");
    assert.deepEqual(asked(world), ["kettle r1 texture"]);
    cli(world, "run");
    assert.deepEqual(asked(world), ["kettle r2 game"]);
  });

  test("a chosen model asks the person when the step after it fails", () => {
    const fails = model("game", { needs: ["texture"], params: { files: ["game.glb"], fail: "out of memory" } });
    const world = storeWith([model("texture"), fails]);
    assert.deepEqual(asked(world), []);
    choose(world, "r1", "texture");
    cli(world, "run");
    assert.deepEqual(asked(world), ["kettle r1 texture"]);
    assert.equal(status(configOf(world)).waiting.length, 1);
  });

  test("it reads as the agent's in the versions, and is no decision on the Review page", () => {
    const views = stage("views", { gate: "owner", params: { files: ["back.png"] } });
    const world = storeWith([views]);
    choose(world, "r1", "views");
    const scope = scopeOf(configOf(world));
    const { versions } = ROUTES["GET /api/asset-versions"](scope, { asset: "kettle" });
    assert.deepEqual(
      versions.map(({ state }) => state),
      ["chosen by session helper"],
    );
    assert.deepEqual(
      inbox(configOf(world)).groups.flatMap(({ decided }) => decided),
      [],
    );
  });

  test("a step with a QA gate in another batch keeps its QA question", () => {
    const views = (gate: "owner" | "qa") => stage("views", { gate, params: { files: ["back.png"] } });
    const world = storeWith([views("owner")]);
    assert.equal(addBatch(world, batch(world, "qa", ["kettle"], [views("qa")], { round: "r1" })).code, 0);
    cli(world, "run");
    assert.deepEqual(
      status(configOf(world)).waiting.map((each) => [each.stage, each.for]),
      [["views", "QA"]],
    );
  });
});

describe("the command a step prints", () => {
  const nextOf = (world: World, asset: string, step: string) =>
    ROUTES["GET /api/steps"](scopeOf(configOf(world)))
      .assets.find(({ id }) => id === asset)
      ?.runs.flatMap(({ steps }) => steps)
      .findLast((each) => each.kind === "gate" && each.stage === step)?.notAsked?.next ?? "";
  const typed = (world: World, line: string) =>
    thurcast(
      { world, config: configFileOf(world) },
      ...line
        .replace(/^thurcast /, "")
        .replace("--seed N", "--seed 1")
        .replaceAll('"', "")
        .split(" "),
    );
  const states = (world: World) =>
    readQueue(world.store)
      .map(({ batch: { name }, state }) => `${name} ${state}`)
      .toSorted();
  const cutouts = (world: World, asset: string, round = "r1") => {
    const made = stage("cutout", { gate: "owner", params: { files: FILES.cutout } });
    assert.equal(addBatch(world, batch(world, `cut-${asset}-${round}`, [asset], [made], { round })).code, 0);
    cli(world, "run");
  };

  test("picks the try in the batch that scored it, and releases no other", async () => {
    const world = makeWorld();
    await queueShapeTries(world, "scored");
    cli(world, "run");
    const [scored] = readQueue(world.store);
    assert.ok(scored);
    const again = { ...scored.batch, name: "held", round: "r9" };
    queueOnHold(world.store, again, "held");
    const held = readQueue(world.store).find(({ batch: { name } }) => name === "held");
    assert.ok(held);
    writeEntry(world.store, { ...held, added_at: "2026-01-01T00:00:00.000Z" });
    assert.deepEqual(states(world), ["held stopped", "scored waiting"]);

    const { code, stderr } = typed(world, nextOf(world, "scout", "winner"));
    assert.equal(code, 0, stderr);
    assert.deepEqual(states(world), ["held stopped", "scored queued"]);
  });

  test("a choice in a stopped batch is kept there, releases nothing, and goes on after the resume", async () => {
    const world = makeWorld();
    await queueShapeTries(world, "scored");
    cli(world, "run");
    assert.equal(cli(world, "stop", "--batch", "scored", "--reason", "later").code, 0);
    const { code, stdout, stderr } = typed(world, `${nextOf(world, "scout", "winner")} --text`);
    assert.equal(code, 0, stderr);
    assert.match(stdout, /batch scored is still stopped: thurcast batch resume scored/);
    assert.deepEqual(states(world), ["scored stopped"]);
    const textured = () => readManifestJson(world, "scout").rounds.r1?.stages.texture?.state;
    cli(world, "run");
    assert.equal(textured(), undefined);
    assert.equal(cli(world, "resume", "--batch", "scored").code, 0);
    cli(world, "run");
    assert.equal(textured(), "checked");
  });

  test("picks the try for the batch that waits, not for the stopped one that scored it", async () => {
    const world = makeWorld();
    await queueShapeTries(world, "scored");
    cli(world, "run");
    const [scored] = readQueue(world.store);
    assert.ok(scored);
    const { batch: first } = scored;
    const stages = first.stages.map((each) =>
      each.stage === "texture" ? { ...each, params: { ...each.params, seed: 5 } } : each,
    );
    assert.equal(addBatch(world, { ...first, name: "again", stages }).code, 0);
    cli(world, "run");
    assert.equal(cli(world, "stop", "--batch", "scored", "--reason", "later").code, 0);
    const { code, stderr } = typed(world, nextOf(world, "scout", "winner"));
    assert.equal(code, 0, stderr);
    assert.deepEqual(states(world), ["again queued", "scored stopped"]);
  });

  test("names the missing batch_b setting for a seed, in the line and in the refusal", () => {
    const world = makeWorld();
    cutouts(world, "kettle");
    const next = nextOf(world, "kettle", "cutout");
    assert.match(next, /^name batch_b in the dashboard config, then thurcast review approve kettle r1 cutout --seed N/);
    const { code, stderr } = typed(world, next.slice(next.indexOf(", then ") + ", then ".length));
    assert.notEqual(code, 0);
    assert.match(stderr, /batch_b/);
    assert.doesNotMatch(stderr, /gate-2 approve/);
  });

  test("needs no batch_b for a cutout of one seed, and names that seed", () => {
    const world = makeWorld();
    const made = stage("cutout", { gate: "owner", params: { files: ["seed-2.cutout.png"] } });
    assert.equal(addBatch(world, batch(world, "one-seed", ["kettle"], [made])).code, 0);
    cli(world, "run");
    const next = nextOf(world, "kettle", "cutout");
    assert.equal(next, 'thurcast review approve kettle r1 cutout --seed 2 --comment "WHY"');
    const { code, stderr } = typed(world, next);
    assert.equal(code, 0, stderr);
  });

  test("gives the reason instead when the asset already has its one texture", () => {
    const world = makeWorld();
    const texture = stage("texture", { params: { files: ["textured.glb"] } });
    assert.equal(addBatch(world, batch(world, "made", ["kettle"], [texture])).code, 0);
    cli(world, "run");
    cutouts(world, "kettle", "r2");
    assert.equal(nextOf(world, "kettle", "cutout"), "");
    const row = status(configOf(world)).batches.find(({ name }) => name === "cut-kettle-r2");
    assert.match(row?.reason ?? "", /^nothing asked, not continued; the texture of kettle already ran/);
    assert.equal(row?.next, undefined);
  });

  test("the status names every asset of the batch that is not continued", () => {
    const world = makeWorld();
    const views = stage("views", { gate: "owner", params: { files: ["back.png"] } });
    assert.equal(addBatch(world, batch(world, "both", ["cup", "jar"], [views])).code, 0);
    cli(world, "run");
    const [row] = status(configOf(world)).batches;
    assert.equal(row?.reason, "nothing asked, not continued: cup, jar");
    assert.match(row?.next ?? "", /review approve cup r1 views/);
  });

  test("an agent's choice leaves the person's earlier approval among the decided", () => {
    const world = makeWorld();
    const model = (seed: number, name: string) => stage("texture", { gate: "owner", params: { files: [name], seed } });
    assert.equal(addBatch(world, batch(world, "one", ["vase"], [model(1, "a.glb")])).code, 0);
    cli(world, "run");
    approve(world, "vase", "texture");
    const game = stage("game", { gate: "owner", needs: ["texture"], params: { files: ["game.glb"] } });
    assert.equal(addBatch(world, batch(world, "two", ["vase"], [model(2, "b.glb"), game], { round: "r2" })).code, 0);
    cli(world, "run");
    const chosen = typed(world, "thurcast review approve vase r2 texture --comment ordered --session helper");
    assert.equal(chosen.code, 0, chosen.stderr);
    const decided = inbox(configOf(world)).groups.flatMap((group) => group.decided);
    assert.deepEqual(
      decided.map(({ asset, round, decision }) => [asset, round, decision]),
      [["vase", "r1", "approved"]],
    );
  });
});
