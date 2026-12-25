import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, request } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { mock, test } from "node:test";
import { Worker } from "node:worker_threads";
import { lock, runnerLockName } from "../../core/src/runner/lock.ts";
import { addBatch, batch, cli, makeWorld, stage, tempDir } from "../../core/test/runner/support.ts";
import type { Scope } from "../src/api.ts";
import { loadDashboard } from "../src/config.ts";
import { answerReport, keptFor } from "../src/report-answers.ts";
import { askReport, type ReportQuestion } from "../src/reports.ts";
import { handler } from "../src/server.ts";
import { signatureOf } from "../src/store-signature.ts";

function projectOver(store: string): Scope & { outside: string; bulk: string } {
  const outside = tempDir("kept-report");
  const bulk = join(outside, "bulk");
  mkdirSync(join(bulk, "anvil"), { recursive: true });
  for (const file of ["findings.json", "seen-1.json"]) writeFileSync(join(outside, file), "[]");
  const qa = { findings: join(outside, "findings.json"), reviewed: join(outside, "seen-*.json") };
  const id = outside.split("-").at(-1)?.toLowerCase();
  const file = join(outside, "dashboard.json");
  writeFileSync(file, JSON.stringify({ projects: [{ id, name: "Demo", store, bulk, qa }] }));
  const dashboard = loadDashboard(file, undefined);
  const [config] = dashboard.projects;
  assert.ok(config);
  return { dashboard, config, env: {}, outside, bulk };
}

function drawnStore() {
  const world = makeWorld();
  addBatch(world, batch(world, "props-1", ["anvil"], [stage("concept", { params: { files: ["concept.png"] } })]));
  assert.equal(cli(world, "run").code, 0);
  return world;
}

test("a kept report is dropped by each change a report can show, and by nothing else", async () => {
  const world = drawnStore();
  const scope = projectOver(world.store);
  let kept = keptFor(scope, 0);
  const isKept = (writes = 0) => {
    const before = kept;
    kept = keptFor(scope, writes);
    return kept === before;
  };
  assert.ok(isKept(), "nothing changed");

  const picture = join(world.store, "anvil", "concept", "r1", "concept.png");
  const repainted = readFileSync(picture);
  writeFileSync(picture, repainted.fill(1));
  assert.ok(!isKept(), "a picture repainted in place");
  writeFileSync(join(scope.outside, "findings.json"), "[ ]");
  assert.ok(!isKept(), "the findings outside the store");
  writeFileSync(join(scope.outside, "seen-2.json"), "[]");
  assert.ok(!isKept(), "a new list of reviewed images outside the store");
  writeFileSync(join(scope.bulk, "anvil", "shape.glb"), "");
  assert.ok(!isKept(), "a file in the bulk folder");
  addBatch(world, batch(world, "props-2", ["barrel"], [stage("concept")]));
  assert.ok(!isKept(), "a batch added by the command line");
  const elsewhere = tempDir("kept-report-linked");
  mkdirSync(join(elsewhere, "deeper"));
  symlinkSync(elsewhere, join(world.store, "anvil", "linked"));
  symlinkSync(world.store, join(elsewhere, "back-to-the-store"));
  assert.ok(!isKept(), "a linked folder");
  writeFileSync(join(elsewhere, "deeper", "note.txt"), "");
  assert.ok(!isKept(), "a file inside a linked folder");
  symlinkSync("loop", join(world.store, "anvil", "loop"));
  assert.ok(!isKept(), "a link that cannot be followed");
  const runner = await lock(runnerLockName(world.store), "a runner");
  assert.ok(!isKept(), "a runner that started");
  await runner.release();
  assert.ok(!isKept(), "a runner that stopped");
  assert.ok(isKept(), "nothing changed since");
  assert.ok(!isKept(1), "a write through the server");
  assert.ok(isKept(1), "nothing changed since the write");
});

type Start = { projects: object[]; pictures: string[] };

test("a picture that was moved away is no longer shown", () => {
  const { store } = drawnStore();
  const scope = projectOver(store);
  const pictures = () =>
    (JSON.parse(String(answerReport(keptFor(scope, 0), "start of one project", scope).body)) as Start).pictures;
  assert.deepEqual(pictures(), ["anvil/concept/r1/concept.png"]);
  renameSync(join(store, "anvil", "concept", "r1", "concept.png"), join(store, "anvil", "moved.png"));
  assert.deepEqual(pictures(), []);
});

test("an answer made for the projects of before is not given once a project is added", () => {
  const scope = projectOver(drawnStore().store);
  const added = { ...scope.config, id: "added", name: "Added" };
  const grown = { ...scope, dashboard: { ...scope.dashboard, projects: [scope.config, added] } };
  const listed = (asked: Scope) =>
    (JSON.parse(String(answerReport(keptFor(asked, 0), "summary", asked).body)) as Start).projects.length;
  assert.deepEqual([listed(scope), listed(grown), listed(scope)], [1, 2, 1]);
});

test("a report grows old with the clock only while a machine is up", () => {
  const world = drawnStore();
  const scope = projectOver(world.store);
  const instances = join(world.store, "_pipeline", "rentals", "instances");
  const machine = { name: "m-1", batch: "props-1", price_per_hour: 1, running_at: null, deleted_at: null };
  const createdAt = new Date().toISOString();
  const keptAMinuteLater = () => {
    const kept = keptFor(scope, 0);
    answerReport(kept, "summary", scope);
    mock.timers.tick(60_000);
    return keptFor(scope, 0) === kept;
  };
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    assert.ok(keptAMinuteLater());
    mkdirSync(instances, { recursive: true });
    writeFileSync(join(instances, "m-1.json"), JSON.stringify({ ...machine, created_at: createdAt }));
    assert.ok(!keptAMinuteLater());
    writeFileSync(
      join(instances, "m-1.json"),
      JSON.stringify({ ...machine, created_at: createdAt, deleted_at: createdAt }),
    );
    assert.ok(keptAMinuteLater());
  } finally {
    mock.timers.reset();
  }
});

test("a write through the server drops the kept report once it is written and before it is answered", async () => {
  const scope = projectOver(drawnStore().store);
  const asked = mock.method(Worker.prototype, "postMessage", () => {});
  const writesKnown = () => {
    void askReport("summary", scope);
    const question = asked.mock.calls.at(-1)?.arguments[0] as ReportQuestion | undefined;
    return question?.writes ?? 0;
  };
  const filesBefore = signatureOf(scope.config);
  let whenAnswered: { writes: number; isWritten: boolean } | undefined;
  const server = createServer((req, res) => {
    const end = res.end.bind(res) as (body: string) => typeof res;
    res.end = ((body: string) => {
      whenAnswered = { writes: writesKnown(), isWritten: signatureOf(scope.config) !== filesBefore };
      return end(body);
    }) as typeof res.end;
    const { port } = server.address() as AddressInfo;
    void handler(scope.dashboard, new Set(["127.0.0.1"]), port)(req, res);
  });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const before = writesKnown();
    const decision = JSON.stringify({ asset: "anvil", round: "r1", stage: "concept", decision: "approved" });
    const sent = request({
      port: (server.address() as AddressInfo).port,
      host: "127.0.0.1",
      path: `/p/${scope.config.id}/api/stage-reviews`,
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(decision) },
    });
    const arrived = once(server, "request");
    const answered = once(sent, "response") as Promise<[IncomingMessage]>;
    sent.write(decision.slice(0, 10));
    await arrived;
    assert.equal(writesKnown(), before);
    sent.end(decision.slice(10));
    const [answer] = await answered;
    answer.resume();
    assert.equal(answer.statusCode, 200);
    assert.deepEqual(whenAnswered, { writes: before + 1, isWritten: true });
  } finally {
    asked.mock.restore();
    server.close();
    server.closeAllConnections();
  }
});
