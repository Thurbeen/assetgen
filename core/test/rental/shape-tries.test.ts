import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { RunReport } from "../../src/runner/runner.ts";
import { approveGate2 } from "../../src/gate-2.ts";
import { readRegistry } from "../../src/adapters.ts";
import { seenValue } from "../../src/seen.ts";
import { readReviews } from "../../src/runner/plan.ts";
import { recordReview } from "../../src/runner/reviews.ts";
import type { TryScores } from "../../src/shape-tries.ts";
import { batch, cli, cliJson, makeWorld, readManifestJson, stage, type World, workerNotes } from "../runner/support.ts";
import { queueShapeTries } from "./shape-tries-fixture.ts";

async function shapeTriesRan(): Promise<World> {
  const world = makeWorld();
  await queueShapeTries(world);
  const run = cliJson<RunReport>(world, "run");
  assert.equal(run.code, 0, run.stderr + JSON.stringify(run.report));
  return world;
}

const stageOf = (world: World, stage: string) => readManifestJson(world, "scout").rounds["r1"]?.stages[stage];
const scoresOf = (world: World) =>
  JSON.parse(readFileSync(join(world.store, "scout", "winner", "r1", "scores.json"), "utf8")) as TryScores;
const textureJobs = (world: World) =>
  workerNotes(world).filter((note) => note.stage === "texture" && note.event === "end");
const textureFile = (world: World) => readFileSync(join(world.store, "scout", "texture", "r1", "texture.txt"), "utf8");

test("the try whose silhouette matches the approved views wins, and no texture runs before the owner agrees", async () => {
  const world = await shapeTriesRan();

  const scores = scoresOf(world);

  assert.equal(scores.automatic, 2);
  assert.deepEqual(
    scores.tries.map((entry) => entry.try),
    [1, 2, 3],
  );
  const [square, tall, wide] = scores.tries.map((entry) => entry.score);
  assert.ok((tall ?? 0) > 0.95, `the tall try scores ${tall}`);
  assert.ok((tall ?? 0) > (square ?? 1) && (square ?? 0) > (wide ?? 1), JSON.stringify(scores.tries));
  assert.deepEqual(Object.keys(scores.tries[1]?.views ?? {}).sort(), ["back", "front", "left", "right"]);
  assert.equal(stageOf(world, "winner")?.state, "checked");
  assert.equal(stageOf(world, "texture"), undefined);
  assert.deepEqual(textureJobs(world), []);
});

test("approving the winner with no pick textures the automatic winner, in exactly one job", async () => {
  const world = await shapeTriesRan();

  const approval = cli(world, "winner", "approve", "scout", "r1", "--comment", "clean");
  assert.equal(approval.code, 0, approval.stderr);
  const run = cliJson<RunReport>(world, "run");
  assert.equal(run.code, 0, run.stderr + JSON.stringify(run.report));
  cliJson<RunReport>(world, "run");

  assert.equal(textureJobs(world).length, 1);
  assert.match(textureFile(world), /shape\/try-2\.glb=/);
  assert.doesNotMatch(textureFile(world), /shape\/try-[13]\.glb=/);
});

test("a named pick overrides the automatic winner, and is never recorded as the owner's", async () => {
  const world = await shapeTriesRan();

  const approval = cli(world, "winner", "approve", "scout", "r1", "--try", "3", "--comment", "clean");
  assert.equal(approval.code, 0, approval.stderr);
  cliJson<RunReport>(world, "run");

  assert.equal(textureJobs(world).length, 1);
  assert.match(textureFile(world), /shape\/try-3\.glb=/);
  assert.doesNotMatch(textureFile(world), /shape\/try-[12]\.glb=/);
  const reviews = JSON.parse(readFileSync(join(world.store, "_pipeline", "reviews.json"), "utf8")) as {
    entries: { stage: string; comment: string; by: string }[];
  };
  assert.match(reviews.entries.at(-1)?.comment ?? "", /picked try 3 over the automatic try 2/);
  assert.equal(reviews.entries.at(-1)?.by, "an agent on the command line");
  assert.notEqual(cli(world, "winner", "approve", "scout", "r1", "--comment", "clean", "--by", "owner").code, 0);
});

test("picking again before the texture runs replaces the pick without a second texture job", async () => {
  const world = await shapeTriesRan();
  assert.equal(cli(world, "winner", "approve", "scout", "r1", "--try", "1", "--comment", "clean").code, 0);

  assert.equal(cli(world, "winner", "approve", "scout", "r1", "--try", "3", "--comment", "clean").code, 0);
  cliJson<RunReport>(world, "run");

  assert.equal(textureJobs(world).length, 1);
  assert.match(textureFile(world), /shape\/try-3\.glb=/);
});

test("once the texture ran, another pick is refused and no second texture job runs", async () => {
  const world = await shapeTriesRan();
  assert.equal(cli(world, "winner", "approve", "scout", "r1", "--comment", "clean").code, 0);
  cliJson<RunReport>(world, "run");

  const again = cli(world, "winner", "approve", "scout", "r1", "--try", "3", "--comment", "clean");
  cliJson<RunReport>(world, "run");

  assert.equal(again.code, 1);
  assert.match(again.stderr, /texture of scout already ran for try 2/);
  assert.equal(textureJobs(world).length, 1);
});

test("a try that does not exist is refused", async () => {
  const world = await shapeTriesRan();

  const approval = cli(world, "winner", "approve", "scout", "r1", "--try", "4", "--comment", "clean");

  assert.equal(approval.code, 1);
  assert.match(approval.stderr, /scout has no try 4/);
});

test("the plain stage approval is refused at the winner, because it names no try", async () => {
  const world = await shapeTriesRan();

  assert.throws(
    () =>
      recordReview(world.store, {
        asset: "scout",
        round: "r1",
        stage: "winner",
        decision: "approved",
        comment: "",
        by: "owner",
      }),
    /the winner of scout is approved with its try: thurcast winner approve/,
  );
});

test("once the texture ran, gate 2 cannot be approved again, so the asset never needs a second texture", async () => {
  const world = await shapeTriesRan();
  assert.equal(cli(world, "winner", "approve", "scout", "r1", "--comment", "clean").code, 0);
  cliJson<RunReport>(world, "run");

  assert.throws(
    () =>
      approveGate2(world.store, {
        asset: "scout",
        round: "r1",
        seed: 1,
        by: "owner",
        batchB: { version: 2, name: "b", project: "Tabletop", round: "r1", workers: {}, stages: [] },
      }),
    /the texture of scout already ran for try 2: gate 2 cannot change the seed now/,
  );
});

test("a second batch B of the asset textures nothing, since no try is pinned for it", async () => {
  const world = makeWorld();
  const tries = await queueShapeTries(world);
  await queueShapeTries(world, "b-scout-again", tries);
  cliJson<RunReport>(world, "run");
  assert.equal(cli(world, "winner", "approve", "scout", "r1", "--comment", "clean").code, 0);

  const run = cliJson<RunReport>(world, "run");

  assert.equal(textureJobs(world).length, 1);
  assert.match(
    run.report.waiting.find((waiting) => waiting.stage === "texture")?.reason ?? "",
    /texture pins no shape try of this winner: approve the winner with thurcast winner approve/,
  );
});

test("a pinned try that is not one of the winner's tries holds the texture", async () => {
  const world = await shapeTriesRan();
  assert.equal(cli(world, "winner", "approve", "scout", "r1", "--try", "3", "--comment", "clean").code, 0);
  const entryFile = join(world.store, "_pipeline", "queue", "b-scout.json");
  const entry = JSON.parse(readFileSync(entryFile, "utf8"));
  const stranger = "cutout/r1/seed-2.cutout.png";
  entry.batch.assets[0].inputs.texture["shape/try-3.glb"] = {
    file: stranger,
    sha256: createHash("sha256")
      .update(readFileSync(join(world.store, "scout", stranger)))
      .digest("hex"),
  };
  writeFileSync(entryFile, JSON.stringify(entry));

  const run = cliJson<RunReport>(world, "run");

  assert.deepEqual(textureJobs(world), []);
  assert.match(
    run.report.waiting.find((waiting) => waiting.stage === "texture")?.reason ?? "",
    /texture pins no shape try of this winner/,
  );
});

test("a pick that is refused for a lost file leaves the queue as it was", async () => {
  const world = await shapeTriesRan();
  const scores = join(world.store, "scout", "winner", "r1", "scores.json");
  writeFileSync(scores, `${readFileSync(scores, "utf8")} `);
  const queue = join(world.store, "_pipeline", "queue");
  const entries = () => readdirSync(queue).map((file) => readFileSync(join(queue, file), "utf8"));
  const before = entries();

  assert.match(
    cli(world, "winner", "approve", "scout", "r1", "--try", "3", "--comment", "the best").stderr,
    /cannot be approved/,
  );

  assert.deepEqual(entries(), before);
});

const inATask = (world: World): World => ({ ...world, env: { ...world.env, FLEET_TASK: "scout-builder" } });
const PICK = ["winner", "approve", "scout", "r1", "--try", "3", "--comment", "clean"];

test("a Fleet Task approves a winner only with the session and the words of the person, recorded as theirs", async () => {
  const world = await shapeTriesRan();
  assert.match(cli(inATask(world), ...PICK).stderr, /winner approve needs --session NAME.*nothing changed/);
  assert.match(cli(inATask(world), ...PICK, "--session", "props").stderr, /winner approve needs --words/);
  assert.deepEqual(readReviews(world.store), []);

  const words = ["--session", "props", "--words", "take the wide one"];
  assert.match(cli(inATask(world), ...PICK, ...words).stderr, /needs --seen VALUE.*nothing changed/);
  assert.deepEqual(readReviews(world.store), []);
  const winner = readManifestJson(world, "scout").rounds.r1?.stages.winner?.outputs ?? {};
  const said = cli(inATask(world), ...PICK, ...words, "--seen", seenValue(winner));

  assert.equal(said.code, 0, said.stderr);
  assert.deepEqual(
    readReviews(world.store).map(({ by, words }) => [by, words]),
    [["owner, through Fleet Task scout-builder, session props", "take the wide one"]],
  );
});

test("a choice whose batch cannot be queued is recorded once, and the repeat only queues", async () => {
  const world = await shapeTriesRan();
  const queue = join(world.store, "_pipeline", "queue");
  chmodSync(queue, 0o555);
  const failed = cli(world, ...PICK);
  chmodSync(queue, 0o755);
  assert.notEqual(failed.code, 0);
  const before = readReviews(world.store);
  assert.equal(before.length, 1);

  const repeat = cli(world, ...PICK);

  assert.equal(repeat.code, 0, repeat.stderr);
  assert.deepEqual(readReviews(world.store), before);
  cliJson<RunReport>(world, "run");
  assert.match(textureFile(world), /shape\/try-3\.glb=/);
});

test("picking an earlier try again after another one is a new choice", async () => {
  const world = await shapeTriesRan();
  for (const pick of ["3", "1", "3"])
    assert.equal(cli(world, "winner", "approve", "scout", "r1", "--try", pick, "--comment", "clean").code, 0);
  assert.equal(readReviews(world.store).length, 3);
});

test("a repeated choice tries the adapter round again, and says when it still cannot be queued", async () => {
  const world = await shapeTriesRan();
  writeFileSync(join(world.store, "_pipeline", "adapters.json"), "not a document");
  const request = {
    asset: "scout",
    round: "r1",
    stage: "winner",
    decision: "approved",
    comment: "",
    by: "owner",
  } as const;
  const choose = () => recordReview(world.store, request, new Date(), { choosesOne: true });
  assert.ok(choose().rounds_not_queued);
  assert.ok(choose().rounds_not_queued);
  assert.equal(readReviews(world.store).length, 1);
});

test("an adapter round that a repeated choice queues has the time it was queued, not that of the first choice", async () => {
  const world = await shapeTriesRan();
  const registry = join(world.store, "_pipeline", "adapters.json");
  writeFileSync(registry, "not a document");
  const request = {
    asset: "scout",
    round: "r1",
    stage: "winner",
    decision: "approved",
    comment: "",
    by: "owner",
  } as const;
  const choose = (at: string) => recordReview(world.store, request, new Date(at), { choosesOne: true });
  assert.ok(choose("2026-01-01T10:00:00Z").rounds_not_queued);
  const trains = stage("turn-lora", { params: { files: ["adapter.safetensors"] } });
  const { round: _round, assets: _assets, ...template } = batch(world, "adapters-turn", [], [trains]);
  const turn = { every: 1, template, approvals_counted: 0, rounds: [] };
  writeFileSync(registry, JSON.stringify({ version: 1, loops: { turn } }));

  assert.equal(choose("2026-01-02T10:00:00Z").rounds_not_queued, undefined);

  const [queued] = readRegistry(world.store)?.loops.turn?.rounds ?? [];
  assert.equal(Date.parse(queued?.queued_at ?? ""), Date.parse("2026-01-02T10:00:00Z"));
});

test("a choice of an agent outside a Fleet Task is recorded under the session it names", async () => {
  const world = await shapeTriesRan();
  assert.equal(cli(world, ...PICK, "--session", "props").code, 0);
  assert.equal(readReviews(world.store)[0]?.by, "session props");
});
