import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { approveListed, listToApprove, undoApprovals } from "../src/approve-list.ts";
import { keepVersion } from "../src/current-version.ts";
import { recordUnlessMoved } from "../src/runner/reviews-lock.ts";
import { writeJsonAtomic } from "../src/runner/files.ts";
import { readReviews } from "../src/runner/plan.ts";
import { addBatch, batch, cli, makeWorld, stage, type World } from "./runner/support.ts";

process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), "approve-races-"));

const BY = "owner, through session chat";
const ALL = { assets: [] };
const picture = (gate: "owner" | "checks") => stage("concept", { gate, params: { files: ["one.png"] } });
const model = (needs: string[] = []) => stage("game", { gate: "owner", needs, params: { files: ["game.glb"] } });

function add(world: World, name: string, stages: Parameters<typeof batch>[3]) {
  const { code, stderr } = addBatch(world, batch(world, name, ["lantern"], stages));
  assert.equal(code, 0, stderr);
}

function justBeforeLock<T>(nth: number, change: () => void, work: () => T): T {
  const { exec } = DatabaseSync.prototype;
  let locks = 0;
  DatabaseSync.prototype.exec = function (sql) {
    if (sql === "BEGIN EXCLUSIVE" && ++locks === nth) change();
    return exec.call(this, sql);
  };
  try {
    const result = work();
    assert.ok(locks >= nth, `the lock was taken ${locks} times, so the change was not made`);
    return result;
  } finally {
    DatabaseSync.prototype.exec = exec;
  }
}

const approveAll = ({ store }: World) => {
  const { listed } = listToApprove(store, ALL, () => {});
  return () => approveListed(store, ALL, listed, { words: "yes", by: BY }, () => {});
};
const approvedOnFile = ({ store }: World) => readReviews(store).map(({ asset, stage }) => `${asset} ${stage}`);

test("a model is not approved when a batch queued meanwhile makes its picture a question too", () => {
  const world = makeWorld();
  add(world, "b1", [picture("checks"), model()]);
  cli(world, "run");
  const approve = approveAll(world);
  const { approved, left_out } = justBeforeLock(1, () => add(world, "b2", [picture("owner")]), approve);
  assert.deepEqual([approved, left_out.map(({ asset }) => asset)], [[], ["lantern"]]);
  assert.match(left_out[0]?.reason ?? "", /what it settles changed since you saw it/);
  assert.deepEqual(approvedOnFile(world), []);
});

test("an undo keeps an approval that a step was made from meanwhile", () => {
  const world = makeWorld();
  add(world, "b1", [picture("owner"), model(["concept"])]);
  cli(world, "run");
  const { call } = approveAll(world)();
  const undo = () => undoApprovals(world.store, call, BY);
  const { withdrawn, kept } = justBeforeLock(2, () => cli(world, "run"), undo);
  assert.deepEqual([withdrawn, kept.map(({ reason }) => reason)], [[], ["game of Version 1 was made from it"]]);
  assert.deepEqual(approvedOnFile(world), ["lantern concept"]);
});

test("an undo keeps an approval that an adapter round was queued with meanwhile", () => {
  const world = makeWorld();
  add(world, "b1", [picture("owner")]);
  cli(world, "run");
  const { call } = approveAll(world)();
  const { round: _round, assets: _assets, ...template } = batch(world, "adapters-style-1", [], [picture("checks")]);
  const queued_at = new Date(Date.now() + 1000).toISOString();
  const rounds = [{ round: 1, batch: "adapters-style-1", asset: "style-1", queued_at, approvals: 1 }];
  const registry = { version: 1, loops: { style: { every: 50, template, approvals_counted: 1, rounds } } };
  const queueRound = () => writeJsonAtomic(join(world.store, "_pipeline", "adapters.json"), registry);
  const { withdrawn, kept } = justBeforeLock(2, queueRound, () => undoApprovals(world.store, call, BY));
  assert.deepEqual(
    [withdrawn, kept.map(({ reason }) => reason)],
    [[], ["the adapter round style-1 was queued with it"]],
  );
});

test("a list is read again when a version was kept meanwhile", () => {
  const world = makeWorld();
  add(world, "b1", [picture("owner"), model()]);
  cli(world, "run");
  add(world, "b2", [stage("game", { gate: "owner", params: { files: ["other.glb"] } })]);
  cli(world, "run");
  const keepTheFirst = () => keepVersion(world.store, "lantern", { version: 1, was: 2, kept_by: BY, session: "chat" });
  const { approved } = justBeforeLock(1, keepTheFirst, approveAll(world));
  assert.deepEqual([approved, approvedOnFile(world)], [[], []]);
});

test("a store that keeps changing is named as the reason, not another decision", () => {
  const { store } = makeWorld();
  let changes = 0;
  const change = () => writeJsonAtomic(join(store, "_pipeline", "adapters.json"), { changes: ++changes });
  assert.throws(() => recordUnlessMoved(store, change, () => {}), /the store kept changing while it was read/);
});
