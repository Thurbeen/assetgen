import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { liveStore } from "../../core/test/live-store.ts";
import {
  addBatch,
  batch,
  cli,
  makeWorld,
  readManifestJson,
  review,
  stage,
  tempDir,
  type World,
} from "../../core/test/runner/support.ts";
import { loadDashboard } from "../src/config.ts";
import { inbox } from "../src/inbox.ts";

function inboxOf(store: string, more: object = {}) {
  const file = join(tempDir("inbox-config"), "dashboard.json");
  writeFileSync(file, JSON.stringify({ projects: [{ id: "demo", name: "Demo", store, ...more }] }));
  const { groups, total } = inbox(loadDashboard(file, undefined).projects[0] as Parameters<typeof inbox>[0]);
  const named = (list: "items" | "decided" | "failed") =>
    groups.flatMap((group) => group[list].map(({ asset, stage: at }) => `${asset} ${at}`)).sort();
  return { groups, total, waiting: named("items"), decided: named("decided"), failed: named("failed") };
}

function decide(world: World, asset: string, decision: "approved" | "redo", comment = "", at = "concept") {
  const outputs = readManifestJson(world, asset).rounds.r1?.stages[at]?.outputs ?? {};
  review(world, [{ asset, stage: at, decision, outputs, comment }]);
}

test("a decided image stays listed when its batch is refused", () => {
  const world = makeWorld();
  addBatch(world, batch(world, "icons-1", ["lamp", "stool"], [stage("concept", { gate: "owner" })]));
  assert.equal(cli(world, "run").code, 0);
  decide(world, "lamp", "approved");
  assert.deepEqual(inboxOf(world.store).decided, ["lamp concept"]);
  const queued = join(world.store, "_pipeline", "queue", "icons-1.json");
  writeFileSync(queued, readFileSync(queued, "utf8").replace('"local"', '"rented"'));
  const refused = inboxOf(world.store);
  assert.deepEqual(refused.waiting, [], "the batch is refused");
  assert.deepEqual(refused.decided, ["lamp concept"]);
});

test("a redo on a stage that no person reviews adds nothing to Review", () => {
  const world = makeWorld();
  addBatch(world, batch(world, "icons-1", ["lamp"], [stage("polish")]));
  assert.equal(cli(world, "run").code, 0);
  decide(world, "lamp", "redo", "smoother", "polish");
  assert.deepEqual(inboxOf(world.store).groups, []);
});

test("a redo is decided until it runs, failed once its run failed, and waiting once it is drawn", () => {
  const world = makeWorld();
  addBatch(world, batch(world, "icons-1", ["lamp", "stool"], [stage("concept", { gate: "owner" })]));
  cli(world, "run");
  for (const asset of ["lamp", "stool"]) decide(world, asset, "redo", "rounder");
  const asked = inboxOf(world.store);
  assert.deepEqual(asked.decided, ["lamp concept", "stool concept"]);
  assert.ok(asked.groups[0]?.decided.every(({ waitsForARun }) => waitsForARun));
  cli(world, "run");
  const drawn = inboxOf(world.store);
  assert.deepEqual([drawn.waiting, drawn.decided], [["lamp concept", "stool concept"], []]);
  const file = join(world.store, "lamp", "manifest.json");
  const manifest = readManifestJson(world, "lamp");
  const latest = Object.values(manifest.rounds).at(-1)?.stages.concept;
  Object.assign(latest ?? {}, { state: "failed", error: "out of memory", outputs: {} });
  writeFileSync(file, JSON.stringify(manifest));
  const failed = inboxOf(world.store);
  assert.deepEqual([failed.failed, failed.decided, failed.waiting], [["lamp concept"], [], ["stool concept"]]);
  assert.equal(failed.groups[0]?.failed[0]?.reason, "out of memory");
});

test("a store that another program writes lists its decided and failed images too", () => {
  const { store, findings, reviewed } = liveStore();
  const { groups, decided, failed } = inboxOf(store, { qa: { findings, reviewed } });
  assert.deepEqual(decided, ["lantern concept"]);
  assert.deepEqual(failed, ["crate concept"]);
  const { decision, by, round } = groups.flatMap((group) => group.decided)[0] ?? {};
  assert.deepEqual({ decision, by, round }, { decision: "approved", by: "owner", round: "glow-fix" });
  assert.match(groups.flatMap((group) => group.failed)[0]?.reason ?? "", /out of memory/);
});
