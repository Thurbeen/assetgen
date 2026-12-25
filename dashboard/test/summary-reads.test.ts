import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import { mock, test } from "node:test";
import {
  addBatch,
  batch,
  cli,
  makeWorld,
  readManifestJson,
  review,
  stage,
  tempDir,
} from "../../core/test/runner/support.ts";
import { summary } from "../src/api.ts";
import { loadDashboard } from "../src/config.ts";

const ASSETS = ["anvil", "barrel", "crate", "lamp", "stool"];

function manifestReadsDuring(work: () => void): number {
  const reads = mock.method(fs, "readFileSync");
  syncBuiltinESMExports();
  try {
    work();
    return reads.mock.calls.filter(({ arguments: [path] }) => String(path).endsWith("manifest.json")).length;
  } finally {
    reads.mock.restore();
    syncBuiltinESMExports();
  }
}

function projectOver(store: string, more: object = {}) {
  const file = join(tempDir("summary-reads"), "dashboard.json");
  fs.writeFileSync(
    file,
    JSON.stringify({ projects: [{ id: basename(dirname(file)).toLowerCase(), name: "Demo", store, ...more }] }),
  );
  const dashboard = loadDashboard(file, undefined);
  return { dashboard, config: dashboard.projects[0] as Parameters<typeof summary>[1] };
}

function storeWaitingForReview() {
  const world = makeWorld();
  addBatch(world, batch(world, "props-1", ASSETS, [stage("concept", { gate: "owner" })]));
  assert.equal(cli(world, "run").code, 0);
  return world;
}

test("one summary parses each manifest once", () => {
  const { dashboard, config } = projectOver(storeWaitingForReview().store);

  const reads = manifestReadsDuring(() => assert.equal(summary(dashboard, config).counts.review, ASSETS.length));

  assert.equal(reads, ASSETS.length);
});

test("one summary of a store written by its own scripts parses each manifest once", () => {
  const store = tempDir("scripted-store");
  const write = (path: string, document: object) => {
    fs.mkdirSync(join(store, path, ".."), { recursive: true });
    fs.writeFileSync(join(store, path), JSON.stringify(document));
  };
  for (const id of ASSETS) {
    const views = { status: "done", files: { "views/r1/concept.png": `sha-${id}` } };
    write(`${id}/manifest.json`, { id, rounds: { r1: { stages: { views } } } });
    write(`${id}/views/r1/concept.png`, {});
  }
  const row = { kind: "prop", status: "covered", round: "r1", present: ["front"] };
  write("_pipeline/coverage.json", { rows: ASSETS.map((id) => ({ id, ...row })) });
  write("_pipeline/decisions.json", {
    entries: ASSETS.map((asset) => ({ asset, round: "r1", views: ["front"], decision: "approved", comment: "" })),
  });
  const { dashboard, config } = projectOver(store, {
    progress: { coverage: "_pipeline/coverage.json" },
    review: { decisions: "_pipeline/decisions.json" },
  });

  const reads = manifestReadsDuring(() => assert.equal(summary(dashboard, config).counts.approved, ASSETS.length));

  assert.equal(reads, ASSETS.length);
});

test("a summary shows a manifest written before it, by this process or by the command line", () => {
  const world = storeWaitingForReview();
  const { dashboard, config } = projectOver(world.store);
  const waiting = () => summary(dashboard, config).counts.review;
  assert.equal(waiting(), ASSETS.length);

  const manifest = join(world.store, "anvil", "manifest.json");
  const { size, atime, mtime } = fs.statSync(manifest);
  fs.writeFileSync(manifest, fs.readFileSync(manifest, "utf8").replace('"checked"', '"running"'));
  fs.utimesSync(manifest, atime, mtime);
  assert.equal(fs.statSync(manifest).size, size);
  assert.equal(waiting(), ASSETS.length - 1);

  assert.equal(cli(world, "run").code, 0);
  assert.equal(waiting(), ASSETS.length);
});

test("a summary asked after a decision was written counts that decision", () => {
  const world = storeWaitingForReview();
  const { dashboard, config } = projectOver(world.store);
  assert.equal(summary(dashboard, config).counts.review, ASSETS.length);

  const outputs = readManifestJson(world, "anvil").rounds.r1?.stages.concept?.outputs ?? {};
  review(world, [{ asset: "anvil", stage: "concept", decision: "approved", outputs }]);

  assert.equal(summary(dashboard, config).counts.review, ASSETS.length - 1);
});
