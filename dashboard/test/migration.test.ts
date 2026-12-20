import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startDashboard } from "./dashboard-server.ts";

test("the dashboard server copies an old config folder to the new name on start and keeps the old one", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "assetsmith-migration-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = join(root, "store");
  mkdirSync(store);
  const config = join(root, ".config");
  mkdirSync(join(config, "assetgen"), { recursive: true });
  writeFileSync(join(config, "assetgen", "extra.txt"), "kept");
  const { server } = await startDashboard(["--store", store], {
    env: { ...process.env, HOME: root, XDG_CONFIG_HOME: config, XDG_STATE_HOME: join(root, "state") },
  });
  t.after(() => server.kill());
  assert.equal(readFileSync(join(config, "assetsmith", "extra.txt"), "utf8"), "kept");
  assert.ok(existsSync(join(config, "assetsmith", ".migrated-from-assetgen")));
  assert.ok(existsSync(join(config, "assetgen", "extra.txt")));
});
