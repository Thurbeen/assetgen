import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { addBatch, batch, cli, makeWorld, stage, tempDir } from "../../core/test/runner/support.ts";
import { type RunningDashboard, startDashboard } from "./dashboard-server.ts";

type Board = { assets: { asset: string; stage: string | null; url: string }[]; counts: Record<string, number> };

let dashboard: RunningDashboard;

before(async () => {
  const world = makeWorld();
  const stages = [
    stage("preview", { gate: "owner", params: { files: ["design.png"] } }),
    stage("concept", { needs: ["preview"], params: { files: ["seed-1.png"] } }),
  ];
  assert.equal(addBatch(world, batch(world, "b1", ["kettle", "lamp"], stages)).code, 0);
  cli(world, "run");
  const config = join(tempDir("dashboard-board"), "dashboard.json");
  writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", store: world.store }] }));
  dashboard = await startDashboard(["--config", config]);
});

after(() => dashboard?.server.kill());

test("the board counts each asset once, at the step it sits at, with a link to its run", async () => {
  const board = (await (await fetch(`${dashboard.base}/p/demo/api/board`)).json()) as Board;
  assert.equal(board.counts["waiting-for-you"], 2);
  const kettle = board.assets.find(({ asset }) => asset === "kettle");
  assert.deepEqual([kettle?.stage, kettle?.url], ["preview", "/p/demo/activity?run=kettle%7Cb1"]);
});
