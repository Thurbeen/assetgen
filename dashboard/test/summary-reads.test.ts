import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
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
import { inbox } from "../src/inbox.ts";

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

test("one summary reads the store once, as the Review queue alone does, while no run is live", () => {
  const world = makeWorld();
  addBatch(world, batch(world, "props-1", ASSETS, [stage("concept", { gate: "owner" })]));
  assert.equal(cli(world, "run").code, 0);
  const file = join(tempDir("summary-reads"), "dashboard.json");
  fs.writeFileSync(file, JSON.stringify({ projects: [{ id: "demo", name: "Demo", store: world.store }] }));
  const dashboard = loadDashboard(file, undefined);
  const config = dashboard.projects[0] as Parameters<typeof summary>[1];

  const forTheQueue = manifestReadsDuring(() => assert.equal(inbox(config).total, ASSETS.length));

  const forTheSummary = manifestReadsDuring(() =>
    assert.equal(summary(dashboard, config).counts.review, ASSETS.length),
  );

  assert.equal(forTheSummary, forTheQueue);
});

test("a summary asked after a decision was written counts that decision", () => {
  const world = makeWorld();
  addBatch(world, batch(world, "props-1", ASSETS, [stage("concept", { gate: "owner" })]));
  assert.equal(cli(world, "run").code, 0);
  const file = join(tempDir("summary-reads"), "dashboard.json");
  fs.writeFileSync(file, JSON.stringify({ projects: [{ id: "demo", name: "Demo", store: world.store }] }));
  const dashboard = loadDashboard(file, undefined);
  const config = dashboard.projects[0] as Parameters<typeof summary>[1];
  assert.equal(summary(dashboard, config).counts.review, ASSETS.length);

  const outputs = readManifestJson(world, "anvil").rounds.r1?.stages.concept?.outputs ?? {};
  review(world, [{ asset: "anvil", stage: "concept", decision: "approved", outputs }]);

  assert.equal(summary(dashboard, config).counts.review, ASSETS.length - 1);
});
