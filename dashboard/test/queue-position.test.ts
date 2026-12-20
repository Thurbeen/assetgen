import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { addBatch, batch, leaveARunningJob, makeWorld, stage, tempDir } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS } from "./browser.ts";

const SERVER = join(import.meta.dirname, "..", "src", "server.ts");

type GraphNode = { id: string; slots?: number; assets: { asset: string; state: string; ahead?: number }[] };
type Home = { running: { text: string }[] };

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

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
    const config = join(tempDir("dashboard-queue"), "dashboard.json");
    writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", store: world.store }] }));
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    server = spawn(process.execPath, [SERVER, "--config", config, "--port", String(port)], {
      stdio: process.env.DASHBOARD_TEST_LOG ? "inherit" : "ignore",
    });
    for (let i = 0; ; i++) {
      try {
        await fetch(`${base}/api/projects`);
        break;
      } catch {
        if (i === 100) throw new Error("the dashboard never answered");
        await new Promise((r) => setTimeout(r, 100));
      }
    }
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

  test("the lane row shows n of m running, a queued step its place, and the sidebar counter opens Runs", {
    skip,
  }, async () => {
    const browser = await Browser.launch(findChromium() as string);
    try {
      await browser.viewport(VIEWPORTS[0]);
      await browser.open(`${base}/p/demo/workflow`, "document.querySelector('[data-row=\"previews\"]')");
      assert.match(
        await browser.evaluate<string>(`document.querySelector('[data-row="previews"] .row-counts').textContent`),
        /1 of 1 running/,
      );
      const counter = await browser.evaluate<string>(`document.querySelector('[data-live-counter]').textContent`);
      assert.match(counter, /1 running/);
      assert.match(await browser.evaluate<string>("document.title"), /^\(1 running\) /);

      await browser.evaluate(`document.querySelector('[data-live-counter]').click()`);
      await browser.until("location.pathname === '/p/demo/runs' && document.querySelector('[data-run]')", "Runs");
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
