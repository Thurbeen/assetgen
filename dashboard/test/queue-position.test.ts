import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { lock, runnerLockName } from "../../core/src/runner/lock.ts";
import { addBatch, batch, leaveARunningJob, makeWorld, stage, tempDir } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

type GraphNode = { id: string; slots?: number; assets: { asset: string; state: string; ahead?: number }[] };
type Home = { running: { text: string }[] };

describe("the queue position and the running count", () => {
  let base: string;
  let server: ChildProcess;
  const get = async <Body>(path: string): Promise<Body> => {
    const response = await fetch(`${base}${path}`);
    assert.equal(response.status, 200);
    return (await response.json()) as Body;
  };

  before(async () => {
    const world = makeWorld();
    assert.equal(
      addBatch(
        world,
        batch(world, "b1", ["anvil", "bucket", "crate"], [stage("preview", { params: { sleep_ms: 60_000 } })]),
      ).code,
      0,
    );
    await leaveARunningJob(world);
    await lock(runnerLockName(world.store), "a runner");
    const config = join(tempDir("dashboard-queue"), "dashboard.json");
    writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", store: world.store }] }));
    ({ server, base } = await startDashboard(["--config", config]));
  });

  after(() => server?.kill());

  test("the graph gives each queued asset its place and the lane its slots", async () => {
    const { nodes } = await get<{ nodes: GraphNode[] }>("/p/demo/api/workflow/graph");
    const preview = nodes.find((node) => node.id === "preview");
    assert.equal(preview?.slots, 1);
    assert.deepEqual(
      preview?.assets.map(({ asset, state, ahead }) => [asset, state, ahead]),
      [
        ["anvil", "running", undefined],
        ["bucket", "queued", 0],
        ["crate", "queued", 1],
      ],
    );
  });

  test("a queued step with no history of the jobs ahead gives no start time", async () => {
    const { assets } = await get<{
      assets: { id: string; runs: { steps: { ahead?: number; startsIn?: number }[] }[] }[];
    }>("/p/demo/api/steps");
    const queued = assets
      .flatMap((asset) => asset.runs.flatMap((run) => run.steps))
      .filter((step) => step.ahead !== undefined);
    assert.equal(queued.length, 2);
    assert.ok(queued.every((step) => step.startsIn === undefined));
  });

  test("Home says how many of the local slots run", async () => {
    const home = await get<Home>("/p/demo/api/home");
    assert.equal(home.running[0]?.text, "1 of 1 running on the local machine, 2 queued");
  });

  const skip = findChromium() ? false : "no Chromium found: set CHROME_BIN to run the browser checks";

  test("the step of a path counts what runs and what is queued, a queued step its place, and the sidebar counts it and opens History", {
    skip,
  }, async () => {
    const browser = await Browser.launch(findChromium() as string);
    try {
      await browser.viewport(VIEWPORTS[0]);
      await browser.open(`${base}/p/demo/workflow`, "document.querySelector('[data-step-name=\"preview\"]')");
      assert.deepEqual(
        await browser.evaluate<string[]>(
          `[...document.querySelectorAll('[data-step-name="preview"] .station-count')].map((count) => count.textContent)`,
        ),
        ["1 running", "2 queued"],
      );
      await browser.until(
        `/1 running/.test(document.querySelector('.machine-pulse').getAttribute('aria-label'))`,
        "the runner's count",
      );
      await browser.until("/^\\(1 running\\) /.test(document.title)", "the running count in the title");

      await browser.evaluate(`document.querySelector('#side a[href="/p/demo/activity"]').click()`);
      await browser.until(
        "location.pathname === '/p/demo/activity' && document.querySelector('[data-run-asset]')",
        "Activity",
      );
      await browser.openRunAsset("crate");
      await browser.evaluate(`document.querySelector('[data-run="crate|b1"] [data-action="toggle-run"]').click()`);
      await browser.until(`document.querySelector('[data-run="crate|b1"] .step .state-chip')`, "the steps of crate");
      assert.equal(
        await browser.evaluate<string>(`document.querySelector('[data-run="crate|b1"] .step .state-chip').textContent`),
        "queued · 1 ahead",
      );
    } finally {
      await browser.close();
    }
  });
});
