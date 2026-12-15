import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { RunReport } from "../../src/runner/runner.ts";
import type { StatusReport } from "../../src/runner/status.ts";
import { addBatch, batch, cli, cliJson, cliStart, fakeWorker, makeWorld, readManifestJson, review, stage, started, until, workerNotes, type World } from "./support.ts";

const twoStages = (more: Record<string, unknown> = {}) => [stage("concept", { params: more }), stage("views", { needs: ["concept"], params: more })];

const stateOf = (world: World, asset: string, stageName: string, round = "r1") => readManifestJson(world, asset).rounds[round]?.stages[stageName]?.state;

function sorted(values: string[]): string[] {
  return [...values].sort();
}

test("a batch killed mid-run finishes after a restart and no job runs twice", async () => {
  const world = makeWorld();
  assert.equal(addBatch(world, batch(world, "b1", ["anvil", "barrel", "crate"], twoStages({ sleep_ms: 150 }))).code, 0);

  const first = cliStart(world, "run");
  await until(() => started(world).length === 3, "the third job to start");
  first.child.kill("SIGKILL");
  await first.exited;
  assert.equal(workerNotes(world).filter((n) => n.event === "end").length, 2, "the runner was killed while its third job ran");

  const second = cliJson<RunReport>(world, "run");
  assert.equal(second.code, 0, second.stderr);
  assert.deepEqual(sorted(started(world)), ["anvil/concept", "anvil/views", "barrel/concept", "barrel/views", "crate/concept", "crate/views"]);
  for (const asset of ["anvil", "barrel", "crate"]) for (const name of ["concept", "views"]) assert.equal(stateOf(world, asset, name), "checked");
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
  const first = readManifestJson(world, "anvil").rounds["r1"];
  addBatch(world, batch(world, "b2", ["anvil"], [stage("concept", { params: { files: ["wide"] } })]));
  assert.equal(cliJson<RunReport>(world, "run").report.ran, 1);
  const manifest = readManifestJson(world, "anvil");
  assert.deepEqual(manifest.rounds["r1"], first);
  assert.deepEqual(Object.keys(manifest.rounds["r1-2"]?.stages["concept"]?.outputs ?? {}), ["concept/r1-2/wide.txt"]);
});

test("a failing job is recorded with its error, the other assets finish and the exit code is not zero", () => {
  const world = makeWorld();
  const assets = ["anvil", { id: "barrel", kind: "prop", params: { concept: { fail: "the model ran out of memory" } } }, "crate"];
  addBatch(world, batch(world, "b1", assets, twoStages()));

  const run = cliJson<RunReport>(world, "run");
  assert.equal(run.code, 1);
  const failed = readManifestJson(world, "barrel").rounds["r1"]?.stages["concept"];
  assert.equal(failed?.state, "failed");
  assert.match(failed?.error ?? "", /the model ran out of memory/);
  assert.deepEqual(run.report.failed.map((f) => `${f.asset}/${f.stage}: ${f.error}`), ["barrel/concept: the model ran out of memory"]);
  assert.deepEqual(sorted(started(world)), ["anvil/concept", "anvil/views", "barrel/concept", "crate/concept", "crate/views"]);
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
  const stages = [stage("concept", { gate: "owner", params: { files: ["front", "back"] } }), stage("views", { needs: ["concept"] })];
  addBatch(world, batch(world, "b1", ["anvil"], stages));

  const blocked = cliJson<RunReport>(world, "run");
  assert.equal(blocked.code, 0, blocked.stderr);
  assert.deepEqual(started(world), ["anvil/concept"]);
  assert.deepEqual(blocked.report.waiting.map((w) => `${w.asset}/${w.stage}: ${w.reason}`), ["anvil/views: concept is checked, its gate needs approved"]);
  assert.deepEqual(blocked.report.batches, [{ name: "b1", state: "waiting" }]);

  const outputs = readManifestJson(world, "anvil").rounds["r1"]?.stages["concept"]?.outputs ?? {};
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
  addBatch(world, batch(world, "b1", ["anvil"], [stage("concept", { gate: "owner" }), stage("views", { needs: ["concept"] })]));
  cli(world, "run");
  const outputs = readManifestJson(world, "anvil").rounds["r1"]?.stages["concept"]?.outputs ?? {};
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
  addBatch(world, batch(world, "b1", ["anvil"], [stage("concept", { gate: "owner" }), stage("views", { needs: ["concept"] })]));
  cli(world, "run");
  review(world, [{ asset: "anvil", stage: "concept", decision: "approved", outputs: { "concept/r1/concept.txt": "0".repeat(64) } }]);
  assert.equal(cliJson<RunReport>(world, "run").report.ran, 0);
});

test("a redo request runs before new assets, into a new round that carries the comment", () => {
  const world = makeWorld();
  addBatch(world, batch(world, "b1", ["anvil"], twoStages()));
  cli(world, "run");
  const outputs = readManifestJson(world, "anvil").rounds["r1"]?.stages["concept"]?.outputs ?? {};
  review(world, [{ asset: "anvil", stage: "concept", decision: "redo", outputs, comment: "too dark" }]);
  addBatch(world, batch(world, "b2", ["zebra"], twoStages()));

  const run = cliJson<RunReport>(world, "run");
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(started(world).slice(2), ["anvil/concept", "anvil/views", "zebra/concept", "zebra/views"]);
  const manifest = readManifestJson(world, "anvil");
  assert.equal(manifest.rounds["r1"]?.stages["concept"]?.state, "redo");
  assert.equal(manifest.rounds["r1-2"]?.redo_of, "r1");
  assert.equal(manifest.rounds["r1-2"]?.comment, "too dark");
  assert.match(readFileSync(join(world.store, "anvil", "concept", "r1-2", "concept.txt"), "utf8"), /redo \[too dark\]/);
  assert.match(readFileSync(join(world.store, "anvil", "views", "r1-2", "views.txt"), "utf8"), /redo \[too dark\]/);
  assert.equal(cliJson<RunReport>(world, "run").report.ran, 0);
});

test("stages of an asset under way run before the first stage of a new asset", () => {
  const world = makeWorld();
  addBatch(world, batch(world, "b1", ["anvil", "barrel"], twoStages()));
  cli(world, "run");
  assert.deepEqual(started(world), ["anvil/concept", "anvil/views", "barrel/concept", "barrel/views"]);
});

test("a rented placement is refused with a message that says rentals are disabled", () => {
  const world = makeWorld();
  const rented = batch(world, "b1", ["anvil"], [stage("concept", { placement: "rented" })]);
  const added = addBatch(world, rented);
  assert.equal(added.code, 1);
  assert.match(added.stderr, /stage concept asks for a rented placement: rentals are disabled/);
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
  assert.match(run.report.refused[0]?.reason ?? "", /rentals are disabled/);
  assert.deepEqual(started(world), []);
});

test("auto placement of a variant the local card cannot hold is refused because rentals are disabled", () => {
  const world = makeWorld();
  const spec = batch(world, "b1", ["anvil"], [stage("shape", { placement: "auto" })], { workers: { fake: fakeWorker(world, 24000) } });
  addBatch(world, spec);
  const run = cliJson<RunReport>(world, "run");
  assert.equal(run.code, 1);
  assert.match(run.report.failed[0]?.error ?? "", /needs 24000 MiB of VRAM, the local card has 8192.*rentals are disabled/);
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

test("the runner refuses a store the Python pipeline writes", () => {
  const world = makeWorld();
  const approvals = join(world.store, "_pipeline", "approvals.json");
  addBatch(world, batch(world, "b1", ["anvil"], [stage("concept")]));
  writeFileSync(approvals, JSON.stringify({ version: 1, entries: [] }));
  const run = cli(world, "run");
  assert.equal(run.code, 1);
  assert.match(run.stderr, /holds _pipeline\/approvals.json.*the runner does not write to it/s);
  assert.deepEqual(started(world), []);
  assert.equal(addBatch(world, batch(world, "b2", ["anvil"], [stage("concept")])).code, 1);
});

test("queue and status list each batch with the state of every stage", () => {
  const world = makeWorld();
  addBatch(world, batch(world, "b1", ["anvil"], twoStages()));
  const queued = cliJson<{ batches: { name: string; state: string; assets: number; stages: string[] }[] }>(world, "queue");
  assert.deepEqual(queued.report.batches, [{ name: "b1", state: "queued", assets: 1, stages: ["concept", "views"] }]);
  assert.equal(cliJson<StatusReport>(world, "status").report.batches[0]?.assets[0]?.stages[0]?.state, "queued");

  cli(world, "run");
  const status = cliJson<StatusReport>(world, "status").report;
  assert.equal(status.batches[0]?.state, "done");
  assert.deepEqual(status.batches[0]?.assets[0]?.stages.map((s) => `${s.stage} ${s.state} ${s.round}`), ["concept checked r1", "views checked r1"]);
  assert.match(cli(world, "status").stdout, /anvil\s+views\s+checked/);
  assert.match(cli(world, "queue").stdout, /b1\s+done/);
});

test("every output is recorded with its sha256 and its provenance", () => {
  const world = makeWorld();
  addBatch(world, batch(world, "b1", [{ id: "anvil", kind: "prop", params: { concept: { seed: 11 } } }], [stage("concept")]));
  cli(world, "run");
  const record = readManifestJson(world, "anvil").rounds["r1"]?.stages["concept"];
  assert.deepEqual(record?.provenance, { model_revision: null, tool_versions: { fake: "1.0.0" }, seed: 11, assetgen_commit: "testcommit" });
  assert.equal(cli(world, "verify").code, 0);
  assert.deepEqual(readdirSync(join(world.store, "anvil", "concept", "r1")), ["concept.txt"]);
});
