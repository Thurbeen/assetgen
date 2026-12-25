import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { RunReport } from "../../src/runner/runner.ts";
import { stepsReport } from "../../src/steps.ts";
import type { StatusReport } from "../../src/runner/status.ts";
import { heroManifest, makeStore } from "../fixture-store.ts";
import {
  addBatch,
  askForARedo,
  batch,
  cli,
  cliJson,
  cliStart,
  fakeWorker,
  makeWorld,
  readManifestJson,
  redoAnsweredByAnotherBatch,
  review,
  stage,
  started,
  until,
  workerNotes,
  type World,
} from "./support.ts";

const twoStages = (more: Record<string, unknown> = {}) => [
  stage("concept", { params: more }),
  stage("views", { needs: ["concept"], params: more }),
];

const stateOf = (world: World, asset: string, stageName: string, round = "r1") =>
  readManifestJson(world, asset).rounds[round]?.stages[stageName]?.state;

function sorted(values: string[]): string[] {
  return [...values].sort();
}

test("a batch killed mid-run finishes after a restart and no job runs twice", async () => {
  const world = makeWorld();
  assert.equal(addBatch(world, batch(world, "b1", ["anvil", "barrel", "crate"], twoStages({ sleep_ms: 600 }))).code, 0);

  const first = cliStart(world, "run");
  await until(() => started(world).length >= 3, "the third job to start");
  first.child.kill("SIGKILL");
  await first.exited;
  assert.ok(workerNotes(world).filter((n) => n.event === "end").length <= 3);

  const second = cliJson<RunReport>(world, "run");
  assert.equal(second.code, 0, second.stderr);
  assert.deepEqual(sorted(started(world)), [
    "anvil/concept",
    "anvil/views",
    "barrel/concept",
    "barrel/views",
    "crate/concept",
    "crate/views",
  ]);
  for (const asset of ["anvil", "barrel", "crate"])
    for (const name of ["concept", "views"]) assert.equal(stateOf(world, asset, name), "checked");
  assert.deepEqual(second.report.batches, [{ name: "b1", state: "done" }]);
  assert.equal(cli(world, "verify").code, 0);
  assert.deepEqual(readdirSync(join(world.store, "_pipeline", "jobs")), []);
});

test("running a finished batch again runs no job", () => {
  const world = makeWorld();
  addBatch(world, batch(world, "b1", ["anvil", "barrel"], twoStages()));
  const first = cliJson<RunReport>(world, "run");
  assert.equal(first.code, 0, first.stderr);
  assert.equal(first.report.ran, 4);
  const before = readFileSync(join(world.store, "anvil", "manifest.json"), "utf8");

  const again = cliJson<RunReport>(world, "run");
  assert.equal(again.code, 0);
  assert.equal(again.report.ran, 0);
  assert.equal(again.report.skipped, 4);
  assert.equal(started(world).length, 4);
  assert.equal(readFileSync(join(world.store, "anvil", "manifest.json"), "utf8"), before);
});

test("a job already produced under another batch and round is skipped by its key", () => {
  const world = makeWorld();
  addBatch(world, batch(world, "b1", ["anvil"], twoStages()));
  cli(world, "run");
  addBatch(world, batch(world, "b2", ["anvil"], twoStages(), { round: "r2" }));
  const run = cliJson<RunReport>(world, "run", "--batch", "b2");
  assert.equal(run.report.ran, 0);
  assert.equal(started(world).length, 2);
});

test("a changed param runs the stage again into a new round and leaves the first round as it was", () => {
  const world = makeWorld();
  addBatch(world, batch(world, "b1", ["anvil"], [stage("concept")]));
  cli(world, "run");
  const first = readManifestJson(world, "anvil").rounds.r1;
  addBatch(world, batch(world, "b2", ["anvil"], [stage("concept", { params: { files: ["wide"] } })]));
  assert.equal(cliJson<RunReport>(world, "run").report.ran, 1);
  const manifest = readManifestJson(world, "anvil");
  assert.deepEqual(manifest.rounds.r1, first);
  assert.deepEqual(Object.keys(manifest.rounds["r1-2"]?.stages.concept?.outputs ?? {}), ["concept/r1-2/wide.txt"]);
});

test("a failing job is recorded with its error, the other assets finish and the exit code is not zero", () => {
  const world = makeWorld();
  const assets = [
    "anvil",
    { id: "barrel", kind: "prop", params: { concept: { fail: "the model ran out of memory" } } },
    "crate",
  ];
  addBatch(world, batch(world, "b1", assets, twoStages()));

  const run = cliJson<RunReport>(world, "run");
  assert.equal(run.code, 1);
  const failed = readManifestJson(world, "barrel").rounds.r1?.stages.concept;
  assert.equal(failed?.state, "failed");
  assert.match(failed?.error ?? "", /the model ran out of memory/);
  assert.deepEqual(
    run.report.failed.map((f) => `${f.asset}/${f.stage}: ${f.error}`),
    ["barrel/concept: the model ran out of memory"],
  );
  assert.deepEqual(sorted(started(world)), [
    "anvil/concept",
    "anvil/views",
    "barrel/concept",
    "crate/concept",
    "crate/views",
  ]);
  for (const asset of ["anvil", "crate"]) assert.equal(stateOf(world, asset, "views"), "checked");
  assert.deepEqual(run.report.batches, [{ name: "b1", state: "failed" }]);
  assert.match(cli(world, "status").stdout, /barrel\s+concept\s+failed\s+.*the model ran out of memory/);
});

test("a worker that dies without a result fails its job with the end of its output", () => {
  const world = makeWorld();
  addBatch(world, batch(world, "b1", ["anvil"], [stage("concept", { params: { crash: true } })]));
  const run = cliJson<RunReport>(world, "run");
  assert.equal(run.code, 1);
  assert.match(run.report.failed[0]?.error ?? "", /exit code 3/);
});

test("two batches that fail the same stage of an asset in one round each fail once and the run ends", () => {
  const world = makeWorld();
  addBatch(world, batch(world, "b1", ["anvil"], [stage("concept", { params: { fail: "one" } })]));
  addBatch(world, batch(world, "b2", ["anvil"], [stage("concept", { params: { fail: "two" } })]));
  const run = cliJson<RunReport>(world, "run");
  assert.equal(run.code, 1);
  assert.deepEqual(
    run.report.failed.map((f) => `${f.batch}: ${f.error}`),
    ["b1: one", "b2: two"],
  );
  assert.equal(started(world).length, 2);
});

test("a job two batches share counts once as run and once as skipped", () => {
  const world = makeWorld();
  addBatch(world, batch(world, "b1", ["anvil"], [stage("concept")]));
  addBatch(world, batch(world, "b2", ["anvil"], [stage("concept")]));
  const run = cliJson<RunReport>(world, "run");
  assert.deepEqual([run.report.ran, run.report.skipped], [1, 1]);
});

test("a failed job is tried again by the next run", () => {
  const world = makeWorld();
  const spec = batch(world, "b1", ["anvil"], [stage("concept", { params: { crash: true } })]);
  addBatch(world, spec);
  cli(world, "run");
  assert.equal(cliJson<RunReport>(world, "run").report.failed.length, 1);
  assert.equal(started(world).length, 2);
});

test("a stage behind an owner gate does not start until every output of its input is approved", () => {
  const world = makeWorld();
  const stages = [
    stage("concept", { gate: "owner", params: { files: ["front", "back"] } }),
    stage("views", { needs: ["concept"] }),
  ];
  addBatch(world, batch(world, "b1", ["anvil"], stages));

  const blocked = cliJson<RunReport>(world, "run");
  assert.equal(blocked.code, 0, blocked.stderr);
  assert.deepEqual(started(world), ["anvil/concept"]);
  assert.deepEqual(
    blocked.report.waiting.map((w) => `${w.asset}/${w.stage}: ${w.reason}`),
    ["anvil/views: concept is checked, its gate needs approved"],
  );
  assert.deepEqual(blocked.report.batches, [{ name: "b1", state: "waiting" }]);

  const outputs = readManifestJson(world, "anvil").rounds.r1?.stages.concept?.outputs ?? {};
  const front = { "concept/r1/front.txt": outputs["concept/r1/front.txt"] ?? "" };
  const back = { "concept/r1/back.txt": outputs["concept/r1/back.txt"] ?? "" };
  review(world, [{ asset: "anvil", stage: "concept", decision: "approved", outputs: front }]);
  assert.equal(cliJson<RunReport>(world, "run").report.ran, 0);
  assert.equal(stateOf(world, "anvil", "concept"), "checked");

  review(world, [{ asset: "anvil", stage: "concept", decision: "approved", outputs: back }]);
  const approved = cliJson<RunReport>(world, "run");
  assert.equal(approved.report.ran, 1);
  assert.equal(stateOf(world, "anvil", "concept"), "approved");
  assert.equal(stateOf(world, "anvil", "views"), "checked");
  assert.deepEqual(approved.report.batches, [{ name: "b1", state: "done" }]);
});

test("an approval stops counting when the approved file's bytes change", () => {
  const world = makeWorld();
  addBatch(
    world,
    batch(world, "b1", ["anvil"], [stage("concept", { gate: "owner" }), stage("views", { needs: ["concept"] })]),
  );
  cli(world, "run");
  const outputs = readManifestJson(world, "anvil").rounds.r1?.stages.concept?.outputs ?? {};
  review(world, [{ asset: "anvil", stage: "concept", decision: "approved", outputs }]);
  assert.equal(cliJson<StatusReport>(world, "status").report.batches[0]?.assets[0]?.stages[0]?.state, "approved");

  writeFileSync(join(world.store, "anvil", "concept", "r1", "concept.txt"), "painted over after the approval");
  const run = cliJson<RunReport>(world, "run");
  assert.equal(run.report.ran, 0);
  assert.deepEqual(started(world), ["anvil/concept"]);
  const concept = cliJson<StatusReport>(world, "status").report.batches[0]?.assets[0]?.stages[0];
  assert.equal(concept?.state, "checked");
  assert.match(concept?.note ?? "", /approval void: concept\/r1\/concept.txt changed/);
});

test("an approval of other bytes than the produced ones does not count", () => {
  const world = makeWorld();
  addBatch(
    world,
    batch(world, "b1", ["anvil"], [stage("concept", { gate: "owner" }), stage("views", { needs: ["concept"] })]),
  );
  cli(world, "run");
  review(world, [
    { asset: "anvil", stage: "concept", decision: "approved", outputs: { "concept/r1/concept.txt": "0".repeat(64) } },
  ]);
  assert.equal(cliJson<RunReport>(world, "run").report.ran, 0);
});

test("a redo request runs before an asset under way and a new asset, into a new round that carries the comment", () => {
  const world = makeWorld();
  addBatch(world, batch(world, "a-first", ["zebra"], twoStages()));
  cli(world, "run");
  addBatch(world, batch(world, "b-second", ["newcomer", "anvil"], twoStages()));
  cli(world, "run");
  const outputs = readManifestJson(world, "anvil").rounds.r1?.stages.concept?.outputs ?? {};
  review(world, [{ asset: "anvil", stage: "concept", decision: "redo", outputs, comment: "too dark" }]);
  addBatch(world, batch(world, "c-third", ["late"], twoStages()));
  const before = started(world).length;

  const run = cliJson<RunReport>(world, "run");
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(started(world).slice(before), ["anvil/concept", "anvil/views", "late/concept", "late/views"]);
  const manifest = readManifestJson(world, "anvil");
  assert.equal(manifest.rounds.r1?.stages.concept?.state, "redo");
  assert.equal(manifest.rounds["r1-2"]?.redo_of, "r1");
  assert.equal(manifest.rounds["r1-2"]?.comment, "too dark");
  assert.match(readFileSync(join(world.store, "anvil", "concept", "r1-2", "concept.txt"), "utf8"), /redo \[too dark\]/);
  assert.match(readFileSync(join(world.store, "anvil", "views", "r1-2", "views.txt"), "utf8"), /redo \[too dark\]/);
  assert.equal(cliJson<RunReport>(world, "run").report.ran, 0);
});

test("a redo answered by a later round of another batch plans no job for that asset and stage", () => {
  const world = makeWorld();
  redoAnsweredByAnotherBatch(world);
  assert.equal(stateOf(world, "anvil", "concept", "r1-2"), "checked");
  const before = started(world).length;

  const run = cliJson<RunReport>(world, "run");
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(started(world).slice(before), []);
  const status = cliJson<StatusReport>(world, "status");
  const answered = status.report.batches
    .find((entry) => entry.name === "a-first")
    ?.assets[0]?.stages.find((entry) => entry.stage === "concept");
  assert.equal(answered?.state, "redo");
  assert.equal(answered?.note, "redo of r1 answered by r1-2");
  const steps = stepsReport(world.store)
    .assets.find((asset) => asset.id === "anvil")
    ?.runs.find((entry) => entry.batch === "a-first")?.steps;
  assert.match(steps?.find((entry) => entry.id === "concept")?.detail ?? "", /answered by r1-2/);
  assert.match(steps?.find((entry) => entry.id === "concept.gate")?.detail ?? "", /answered by r1-2/);
  const reviews = JSON.parse(readFileSync(join(world.store, "_pipeline", "reviews.json"), "utf8"));
  assert.deepEqual(
    reviews.entries.map((entry: { decision: string; round: string }) => [entry.decision, entry.round]),
    [["redo", "r1"]],
  );
});

test("a redo review written with a time offset is still answered by a round created after it", () => {
  const world = makeWorld();
  redoAnsweredByAnotherBatch(world);
  const path = join(world.store, "_pipeline", "reviews.json");
  const reviews = JSON.parse(readFileSync(path, "utf8"));
  const at = new Date(Date.parse(reviews.entries[0].at) + 14 * 3600_000).toISOString().replace("Z", "+14:00");
  reviews.entries[0].at = at;
  writeFileSync(path, JSON.stringify(reviews));
  const before = started(world).length;

  assert.equal(cliJson<RunReport>(world, "run").code, 0);
  assert.deepEqual(started(world).slice(before), []);
});

test("a redo answered by a later round stays answered when that round is redone in turn", () => {
  const world = makeWorld();
  redoAnsweredByAnotherBatch(world);
  const outputs = readManifestJson(world, "anvil").rounds["r1-2"]?.stages.concept?.outputs ?? {};
  review(world, [{ asset: "anvil", round: "r1-2", stage: "concept", decision: "redo", outputs, comment: "warmer" }]);
  const before = started(world).length;

  assert.equal(cliJson<RunReport>(world, "run").code, 0);
  assert.deepEqual(started(world).slice(before), ["anvil/concept"]);
  assert.equal(readManifestJson(world, "anvil").rounds["r1-3"]?.redo_of, "r1-2");
});

test("a redo stays answered by a later round that a failed check left produced and that is then redone", () => {
  const world = makeWorld();
  redoAnsweredByAnotherBatch(world);
  const path = join(world.store, "anvil", "manifest.json");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  manifest.rounds["r1-2"].stages.concept.state = "produced";
  writeFileSync(path, JSON.stringify(manifest));
  const outputs = readManifestJson(world, "anvil").rounds["r1-2"]?.stages.concept?.outputs ?? {};
  review(world, [{ asset: "anvil", round: "r1-2", stage: "concept", decision: "redo", outputs, comment: "warmer" }]);

  const status = cliJson<StatusReport>(world, "status");
  const answered = status.report.batches.find((entry) => entry.name === "a-first")?.assets[0]?.stages[0];
  assert.equal(answered?.note, "redo of r1 answered by r1-2");
});

test("a redo with no later round still plans its job", () => {
  const world = makeWorld();
  askForARedo(world);
  const before = started(world).length;

  const run = cliJson<RunReport>(world, "run");
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(started(world).slice(before), ["anvil/concept"]);
  assert.equal(readManifestJson(world, "anvil").rounds["r1-2"]?.redo_of, "r1");
});

test("a stage of an asset under way runs before the first stage of a new asset listed earlier", () => {
  const world = makeWorld();
  addBatch(world, batch(world, "a-first", ["anvil"], [stage("concept")]));
  cli(world, "run");
  addBatch(world, batch(world, "b-second", ["newcomer", "anvil"], twoStages()));
  cli(world, "run");
  assert.deepEqual(started(world).slice(1), ["anvil/views", "newcomer/concept", "newcomer/views"]);
});

test("a redo request in a later batch runs before a new asset of an earlier batch", () => {
  const world = makeWorld();
  addBatch(world, batch(world, "b-second", ["anvil"], [stage("concept")]));
  cli(world, "run");
  const outputs = readManifestJson(world, "anvil").rounds.r1?.stages.concept?.outputs ?? {};
  review(world, [{ asset: "anvil", stage: "concept", decision: "redo", outputs, comment: "again" }]);
  const early = batch(world, "a-first", ["newcomer"], [stage("concept")]);
  const entry = { version: 2, state: "queued", added_at: "2000-01-01T00:00:00.000Z", batch: early };
  writeFileSync(join(world.store, "_pipeline", "queue", "a-first.json"), JSON.stringify(entry));
  cli(world, "run");
  assert.deepEqual(started(world).slice(1), ["anvil/concept", "newcomer/concept"]);
});

test("a rented placement on a worker with no rental block is refused when the batch is added", () => {
  const world = makeWorld();
  const rented = batch(world, "b1", ["anvil"], [stage("concept", { placement: "rented" })]);
  const added = addBatch(world, rented);
  assert.equal(added.code, 1);
  assert.match(added.stderr, /stage concept is placed rented and its worker fake has no rental block/);
  assert.equal(existsSync(join(world.store, "_pipeline", "queue", "b1.json")), false);
});

test("a queue entry written from outside with a rented placement is refused by the runner and no job starts", async () => {
  const world = makeWorld();
  addBatch(world, batch(world, "b1", ["anvil"], [stage("concept")]));
  const path = join(world.store, "_pipeline", "queue", "b1.json");
  const entry = JSON.parse(readFileSync(path, "utf8"));
  entry.batch.stages[0].placement = "rented";
  writeFileSync(path, JSON.stringify(entry));

  const run = cliJson<RunReport>(world, "run");
  assert.equal(run.code, 1);
  assert.match(
    run.report.refused[0]?.reason ?? "",
    /its worker fake has no rental block.*rentals\.enabled is not true/,
  );
  assert.deepEqual(started(world), []);
});

test("auto placement of a variant the local card cannot hold fails the job, because auto does not rent", () => {
  const world = makeWorld();
  const spec = batch(world, "b1", ["anvil"], [stage("shape", { placement: "auto" })], {
    workers: { fake: fakeWorker(world, 24000) },
  });
  addBatch(world, spec);
  const run = cliJson<RunReport>(world, "run");
  assert.equal(run.code, 1);
  assert.match(
    run.report.failed[0]?.error ?? "",
    /needs 24000 MiB of VRAM, the local card has 8192; auto does not rent/,
  );
  assert.deepEqual(started(world), []);
});

test("a batch that breaks the contract is refused with the field named", () => {
  const world = makeWorld();
  const spec = { ...batch(world, "b1", ["anvil"], [stage("concept")]), round: 7 };
  const added = addBatch(world, spec as never);
  assert.equal(added.code, 1);
  assert.match(added.stderr, /\/round/);
});

test("a stage that needs a stage the batch does not hold is refused", () => {
  const world = makeWorld();
  const added = addBatch(world, batch(world, "b1", ["anvil"], [stage("views", { needs: ["concept"] })]));
  assert.equal(added.code, 1);
  assert.match(added.stderr, /stage views needs concept, which is not a stage before it/);
});

test("the runner writes only to a store that init marked, and init refuses a folder that holds anything", () => {
  const unmarked = makeWorld({ initialised: false });
  const added = addBatch(unmarked, batch(unmarked, "b1", ["anvil"], [stage("concept")]));
  assert.equal(added.code, 1);
  assert.match(added.stderr, /is not a runner store: it holds no _pipeline\/store.json.*cli.ts init/s);
  assert.equal(cli(unmarked, "run").code, 1);
  assert.deepEqual(readdirSync(unmarked.store), []);

  assert.equal(cli(unmarked, "init").code, 0);
  assert.equal(addBatch(unmarked, batch(unmarked, "b1", ["anvil"], [stage("concept")])).code, 0);
  assert.equal(cli(unmarked, "init").code, 0);

  const production = { ...makeWorld(), store: makeStore() };
  const refused = cli(production, "init");
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /is not empty.*the runner does not take over a store/s);
  assert.equal(cli(production, "run").code, 1);
  assert.equal(addBatch(production, batch(production, "b1", ["anvil"], [stage("concept")])).code, 1);
  assert.equal(existsSync(join(production.store, "_pipeline", "store.json")), false);
  assert.equal(existsSync(join(production.store, "_pipeline", "queue")), false);
});

test("a batch that names an asset with a version 1 manifest is refused and the manifest stays as it was", () => {
  const world = makeWorld();
  const path = join(world.store, "hero", "manifest.json");
  mkdirSync(join(world.store, "hero"));
  writeFileSync(path, JSON.stringify(heroManifest()));
  addBatch(world, batch(world, "b1", ["hero"], [stage("concept")]));
  addBatch(world, batch(world, "b2", ["anvil"], [stage("concept")]));
  const run = cliJson<RunReport>(world, "run");
  assert.equal(run.code, 1);
  assert.match(run.report.refused[0]?.reason ?? "", /hero\/manifest.json is a version 1 manifest/);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), heroManifest());
  assert.deepEqual(started(world), ["anvil/concept"]);
  assert.match(cli(world, "status").stdout, /batch Concept for hero: refused/);
  const hero = stepsReport(world.store).assets.find((asset) => asset.id === "hero");
  assert.deepEqual([hero?.runs[0]?.state, hero?.previews], ["refused", undefined]);
});

test("a manifest that cannot be read refuses the batch that names it and the other batches run", () => {
  const world = makeWorld();
  mkdirSync(join(world.store, "anvil"));
  writeFileSync(join(world.store, "anvil", "manifest.json"), '{"version": 2, "pro');
  addBatch(world, batch(world, "b1", ["anvil"], [stage("concept")]));
  addBatch(world, batch(world, "b2", ["barrel"], [stage("concept")]));
  const run = cliJson<RunReport>(world, "run");
  assert.match(run.report.refused[0]?.reason ?? "", /anvil\/manifest.json.*is not JSON/);
  assert.deepEqual(started(world), ["barrel/concept"]);
  assert.equal(cli(world, "status").code, 0);
});

test("a file system error on one asset fails its job and the other asset still runs", () => {
  const world = makeWorld();
  mkdirSync(join(world.store, "anvil"));
  writeFileSync(join(world.store, "anvil", "concept"), "a file where the stage folder goes");
  addBatch(world, batch(world, "b1", ["anvil", "barrel"], [stage("concept")]));
  const run = cliJson<RunReport>(world, "run");
  assert.deepEqual(
    run.report.failed.map((f) => f.asset),
    ["anvil"],
  );
  assert.equal(readManifestJson(world, "barrel").rounds.r1?.stages.concept?.state, "checked");
});

test("a second runner on the same store is refused while the first one works, even when the first cannot answer", async () => {
  const world = makeWorld();
  const release = join(mkdtempSync(join(tmpdir(), "thurcast-release-")), "go");
  addBatch(world, batch(world, "b1", ["anvil"], [stage("concept", { params: { hold_until_file: release } })]));
  const first = cliStart(world, "run");
  await until(() => started(world).length === 1, "the job to start");
  first.child.kill("SIGSTOP");
  const second = cli(world, "run");
  first.child.kill("SIGCONT");
  writeFileSync(release, "");
  assert.equal(second.code, 1);
  assert.match(second.stderr, /another runner is working on .*; wait for it to end/);
  assert.equal(await first.exited, 0);
  assert.equal(started(world).length, 1);
});

test("an output whose bytes are not the sha256 its result names fails the job and nothing lands in the round", () => {
  const world = makeWorld();
  addBatch(world, batch(world, "b1", ["anvil"], [stage("concept", { params: { wrong_hash: true } })]));
  const run = cliJson<RunReport>(world, "run");
  assert.equal(run.code, 1);
  assert.match(run.report.failed[0]?.error ?? "", /the output concept.txt is not the file the result names/);
  assert.equal(existsSync(join(world.store, "anvil", "concept")), false);
});

test("a half-written result fails its job and the other assets still run", () => {
  const world = makeWorld();
  const assets = [{ id: "anvil", kind: "prop", params: { concept: { half_result: true } } }, "barrel"];
  addBatch(world, batch(world, "b1", assets, [stage("concept")]));
  const run = cliJson<RunReport>(world, "run");
  assert.equal(run.code, 1);
  assert.match(run.report.failed[0]?.error ?? "", /result.json.*is not JSON/);
  assert.equal(stateOf(world, "barrel", "concept"), "checked");
});

test("a stage behind a QA gate starts once QA passed its input", () => {
  const world = makeWorld();
  addBatch(
    world,
    batch(world, "b1", ["anvil"], [stage("concept", { gate: "qa" }), stage("views", { needs: ["concept"] })]),
  );
  assert.deepEqual(
    cliJson<RunReport>(world, "run").report.waiting.map((w) => w.reason),
    ["concept is checked, its gate needs qa-passed"],
  );
  const outputs = readManifestJson(world, "anvil").rounds.r1?.stages.concept?.outputs ?? {};
  review(world, [{ asset: "anvil", stage: "concept", decision: "qa-passed", outputs }]);
  assert.equal(cliJson<RunReport>(world, "run").report.ran, 1);
  assert.equal(stateOf(world, "anvil", "concept"), "qa-passed");
});

test("names that are properties of every object are plain names, and a stage cannot take the manifest's name", () => {
  const world = makeWorld();
  const spec = batch(world, "b1", ["anvil"], [stage("concept", { worker: "toString" })], {
    round: "constructor",
    workers: { toString: fakeWorker(world) },
  });
  assert.equal(addBatch(world, spec).code, 0);
  const run = cliJson<RunReport>(world, "run");
  assert.equal(run.code, 0, run.stderr);
  assert.equal(stateOf(world, "anvil", "concept", "constructor"), "checked");
  const undefinedWorker = addBatch(world, batch(world, "b2", ["anvil"], [stage("concept", { worker: "valueOf" })]));
  assert.match(undefinedWorker.stderr, /names the worker valueOf, which the batch does not define/);
  assert.match(
    addBatch(world, batch(world, "b3", ["anvil"], [stage("manifest.json")])).stderr,
    /manifest.json is not a stage name/,
  );
});

test("queue and status list each batch with the state of every stage", () => {
  const world = makeWorld();
  addBatch(world, batch(world, "b1", ["anvil"], twoStages()));
  const queued = cliJson<{
    batches: { name: string; title: string; state: string; assets: number; stages: string[] }[];
  }>(world, "queue");
  assert.deepEqual(queued.report.batches, [
    { name: "b1", title: "Concept, Views for anvil", state: "queued", assets: 1, stages: ["concept", "views"] },
  ]);
  assert.equal(cliJson<StatusReport>(world, "status").report.batches[0]?.assets[0]?.stages[0]?.state, "queued");

  cli(world, "run");
  const status = cliJson<StatusReport>(world, "status").report;
  assert.equal(status.batches[0]?.state, "done");
  assert.deepEqual(
    status.batches[0]?.assets[0]?.stages.map((s) => `${s.stage} ${s.state} ${s.round}`),
    ["concept checked r1", "views checked r1"],
  );
  assert.match(cli(world, "status").stdout, /anvil\s+views\s+checked/);
  assert.match(cli(world, "queue").stdout, /Concept, Views for anvil\s+done/);
});

test("every output is recorded with its sha256 and its provenance", () => {
  const world = makeWorld();
  addBatch(
    world,
    batch(world, "b1", [{ id: "anvil", kind: "prop", params: { concept: { seed: 11 } } }], [stage("concept")]),
  );
  cli(world, "run");
  const record = readManifestJson(world, "anvil").rounds.r1?.stages.concept;
  assert.deepEqual(record?.provenance, {
    model_revision: null,
    tool_versions: { fake: "1.0.0" },
    seed: 11,
    assetgen_commit: "testcommit",
  });
  assert.equal(cli(world, "verify").code, 0);
  assert.deepEqual(readdirSync(join(world.store, "anvil", "concept", "r1")), ["concept.txt"]);
});
