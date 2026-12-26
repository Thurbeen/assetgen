import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { liveStore } from "../../core/test/live-store.ts";
import {
  addBatch,
  batch,
  cli,
  makeWorld,
  readManifestJson,
  redoAnsweredByAnotherBatch,
  review,
  stage,
  tempDir,
  type World,
} from "../../core/test/runner/support.ts";
import { finalPrompt, GENERIC_PROJECT } from "../../core/src/project/index.ts";
import { withReferenceClauses } from "../../core/src/workers/klein/style.ts";
import { loadDashboard } from "../src/config.ts";
import { inbox } from "../src/inbox.ts";
import { status } from "../src/status.ts";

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

test("a redo on a stage that no person reviews is in Decided, and adds nothing to what waits or failed", () => {
  const world = makeWorld();
  addBatch(world, batch(world, "icons-1", ["lamp"], [stage("polish")]));
  assert.equal(cli(world, "run").code, 0);
  const before = inboxOf(world.store);
  decide(world, "lamp", "redo", "smoother", "polish");
  const { groups, total, waiting, failed } = inboxOf(world.store);
  assert.deepEqual([total, waiting, failed], [before.total, before.waiting, before.failed]);
  assert.deepEqual([total, waiting, failed], [0, [], []]);
  assert.deepEqual(
    groups.flatMap(({ decided }) =>
      decided.map(({ asset, stage, decision, by, note }) => [asset, stage, decision, by, note]),
    ),
    [["lamp", "polish", "redo", "owner", "smoother"]],
  );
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

const LAMP_BRIEF = { prompt: "A brass lamp", seed: 1 };
const PINNED = "references/sample.png";

function pinIn(world: World, asset: string) {
  const bytes = `picture of ${asset}`;
  mkdirSync(join(world.store, asset, "references"), { recursive: true });
  writeFileSync(join(world.store, asset, PINNED), bytes);
  return { file: PINNED, sha256: createHash("sha256").update(bytes).digest("hex") };
}

function itemOf(world: World, asset: string) {
  const item = inboxOf(world.store)
    .groups.flatMap(({ items }) => items)
    .find((each) => each.asset === asset);
  assert.ok(item, `${asset} waits`);
  return item;
}

test("the subject is the picture an image is redrawn from, and never a style sample", () => {
  const world = makeWorld();
  const finalOf = (id: string, redrawn: 0 | 1) => {
    const prompt = finalPrompt(GENERIC_PROJECT, { id, kind: "prop", prompt: "A brass lamp" }, { redrawn, samples: 1 });
    return {
      id,
      kind: "prop",
      brief: LAMP_BRIEF,
      inputs: { final: { [PINNED]: pinIn(world, id) } },
      params: { final: { files: ["final.png"], draws: [{ output: "final.png", prompt, references: [PINNED] }] } },
    };
  };
  const previewed = withReferenceClauses("A brass lamp.", {
    styleImages: [{ name: PINNED, ...pinIn(world, "styled_preview"), takes: ["palette"], note: "" }],
  });
  const preview = finalOf("styled_preview", 0);
  Object.assign(preview.params.final.draws[0] ?? {}, { prompt: previewed });
  const assets = [finalOf("redrawn", 1), finalOf("styled", 0), preview];
  addBatch(world, batch(world, "final-1", assets, [stage("final", { gate: "owner" })]));
  assert.equal(cli(world, "run").code, 0);
  assert.deepEqual(itemOf(world, "redrawn").subject, { picture: `redrawn/${PINNED}` });
  assert.deepEqual(itemOf(world, "styled").subject, { text: "A brass lamp" });
  assert.deepEqual(itemOf(world, "styled_preview").subject, { text: "A brass lamp" });
});

test("the subject is the picture of an earlier stage, and the recorded prompt when the brief is not in it", () => {
  const world = makeWorld();
  const draws = (references: string[], prompt: string) => ({ draws: [{ output: "final.png", prompt, references }] });
  const stages = [
    stage("concept", { params: { files: ["concept.png"] } }),
    stage("final", { needs: ["concept"], gate: "owner", params: { files: ["final.png"] } }),
  ];
  const assets = [
    { id: "lamp", kind: "prop", params: { final: draws(["concept/concept.png"], "Redraw it.") } },
    { id: "stool", kind: "prop", brief: LAMP_BRIEF, params: { final: draws([], "A tin stool.") } },
  ];
  addBatch(world, batch(world, "final-1", assets, stages));
  assert.equal(cli(world, "run").code, 0);
  assert.deepEqual(itemOf(world, "lamp").subject, { picture: "lamp/concept/r1/concept.png" });
  assert.deepEqual(itemOf(world, "stool").subject, { text: "A tin stool." });
});

test("the earlier round is the one the redo was asked on, for each stage that shares a round", () => {
  const world = makeWorld();
  const drawn = (name: string) => stage(name, { gate: "owner", params: { files: [`${name}.png`] } });
  addBatch(world, batch(world, "icons-1", ["lamp"], [drawn("concept"), drawn("poster")]));
  cli(world, "run");
  assert.equal(itemOf(world, "lamp").earlier, undefined);
  decide(world, "lamp", "redo", "rounder");
  cli(world, "run");
  assert.deepEqual(itemOf(world, "lamp").earlier, {
    round: "r1",
    note: "rounder",
    pictures: ["lamp/concept/r1/concept.png"],
  });
  const redrawn = readManifestJson(world, "lamp").rounds["r1-2"]?.stages.concept?.outputs ?? {};
  review(world, [{ asset: "lamp", round: "r1-2", stage: "concept", decision: "approved", outputs: redrawn }]);
  decide(world, "lamp", "redo", "larger letters", "poster");
  cli(world, "run");
  const { stage: at, round, earlier } = itemOf(world, "lamp");
  assert.deepEqual([at, round], ["poster", "r1-3"]);
  assert.deepEqual(earlier, { round: "r1", note: "larger letters", pictures: ["lamp/poster/r1/poster.png"] });
});

test("a redo answered by another batch is the earlier round", () => {
  const world = makeWorld();
  redoAnsweredByAnotherBatch(world);
  const owned = join(world.store, "_pipeline", "queue", "b-second.json");
  writeFileSync(
    owned,
    readFileSync(owned, "utf8")
      .replace('"gate":"checks"', '"gate":"owner"')
      .replace('"gate": "checks"', '"gate": "owner"'),
  );
  assert.equal(itemOf(world, "anvil").earlier?.note, "too dark");
});

test("a new draw is not an answer to a redo that an approval settled", () => {
  const world = makeWorld();
  const drawn = (tone: string) => stage("concept", { gate: "owner", params: { files: ["concept.png"], tone } });
  addBatch(world, batch(world, "icons-1", ["lamp"], [drawn("warm")]));
  cli(world, "run");
  decide(world, "lamp", "redo", "too dark");
  cli(world, "run");
  const outputs = readManifestJson(world, "lamp").rounds["r1-2"]?.stages.concept?.outputs ?? {};
  review(world, [{ asset: "lamp", round: "r1-2", stage: "concept", decision: "approved", outputs }]);
  addBatch(world, batch(world, "icons-2", ["lamp"], [drawn("cold")], { round: "r5" }));
  cli(world, "run");
  const { round, earlier } = itemOf(world, "lamp");
  assert.deepEqual([round, earlier], ["r5", undefined]);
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

test("a picture in image review stays listed while the model of its asset waits", () => {
  const world = makeWorld();
  const drawn = stage("concept", { params: { files: ["concept.png"] } });
  const game = stage("game", { gate: "owner", params: { files: ["m.glb"] } });
  addBatch(world, batch(world, "models-1", ["lamp"], [drawn, game]));
  assert.equal(cli(world, "run").code, 0);
  const row = { id: "lamp", kind: "prop", status: "covered", round: "r1", present: ["front"] };
  writeFileSync(join(world.store, "_pipeline", "coverage.json"), JSON.stringify({ rows: [row] }));
  const reviewed = join(tempDir("reviewed"), "index-1.json");
  writeFileSync(reviewed, JSON.stringify([{ asset: "lamp", view: "front", round: "r1" }]));
  const more = { id: "lamps", progress: { coverage: "_pipeline/coverage.json" }, qa: { reviewed } };
  const { waiting, total } = inboxOf(world.store, more);
  assert.deepEqual(waiting, ["lamp game", "lamp image review"]);
  assert.equal(total, 2);
  const file = join(tempDir("status-config"), "dashboard.json");
  writeFileSync(file, JSON.stringify({ projects: [{ name: "Demo", store: world.store, ...more }] }));
  const told = status(loadDashboard(file, undefined).projects[0] as Parameters<typeof status>[0]);
  assert.equal(told.waiting.filter(({ asset }) => asset === "lamp").length, 2);
});
