import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startDashboard } from "./dashboard-server.ts";

test("the dashboard server reads the previous release's config folder when the new one is missing, and leaves it as it is", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "thurcast-fallback-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = join(root, "store");
  mkdirSync(store);
  const config = join(root, ".config");
  const old = join(config, "assetsmith");
  mkdirSync(old, { recursive: true });
  writeFileSync(
    join(old, "dashboard.json"),
    JSON.stringify({ title: "Kettle Works", projects: [{ id: "kettle", store }] }),
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: root,
    XDG_CONFIG_HOME: config,
    XDG_STATE_HOME: join(root, "state"),
  };
  delete env.THURCAST_DASHBOARD_CONFIG;
  delete env.ASSETSMITH_DASHBOARD_CONFIG;
  const { server, base, output } = await startDashboard([], { env });
  t.after(() => server.kill());
  const summary = (await (await fetch(`${base}/api/summary`)).json()) as { title: string };
  assert.equal(summary.title, "Kettle Works");
  assert.match(output.join(""), /assetsmith is deprecated, move it to .*thurcast/);
  assert.ok(!existsSync(join(config, "thurcast")));
  assert.deepEqual(readdirSync(old), ["dashboard.json"]);
});
