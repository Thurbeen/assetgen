import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { placeOf } from "../../core/src/bulk.ts";
import { loadDashboard } from "../src/config.ts";
import { storeFile } from "../src/steps.ts";

test("a project's bulk root defaults to the machine's bulk root and its id, and files are served from both places", () => {
  const root = mkdtempSync(join(tmpdir(), "bulk-dashboard-"));
  const store = join(root, "store");
  const bulkRoot = join(root, "bulk");
  mkdirSync(join(store, "anvil", "views", "r1"), { recursive: true });
  mkdirSync(join(bulkRoot, "demo", "anvil", "shape", "r1"), { recursive: true });
  writeFileSync(join(store, "anvil", "views", "r1", "front.png"), "png");
  writeFileSync(join(bulkRoot, "demo", "anvil", "shape", "r1", "model.glb"), "glb");
  const path = join(root, "dashboard.json");
  writeFileSync(
    path,
    JSON.stringify({
      bulk_root: bulkRoot,
      projects: [
        { id: "demo", store },
        { id: "own", store: root, bulk: join(root, "x") },
      ],
    }),
  );

  const [demo, own] = loadDashboard(path, undefined).projects;
  assert.equal(demo?.bulk, join(bulkRoot, "demo"));
  assert.equal(own?.bulk, join(root, "x"));
  assert.ok(demo);
  assert.equal(placeOf(store, "anvil/views/r1/front.png"), "synced");
  assert.equal(placeOf(store, "anvil/shape/r1/model.glb"), "bulk");
  assert.equal(storeFile(demo, "anvil/views/r1/front.png")?.path, join(store, "anvil", "views", "r1", "front.png"));
  assert.equal(
    storeFile(demo, "anvil/shape/r1/model.glb")?.path,
    join(bulkRoot, "demo", "anvil", "shape", "r1", "model.glb"),
  );
});
