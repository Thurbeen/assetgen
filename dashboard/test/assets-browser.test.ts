import assert from "node:assert/strict";
import { type ChildProcess, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { scratchFolder, writePng } from "../../core/test/mesh/shapes.ts";
import { addBatch, batch, cli, makeWorld, stage, tempDir, type World } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const RERUN = "props-1.lantern.concept.rerun-1";
const LAUNCH = join(import.meta.dirname, "..", "src", "launch.mjs");
const GRID = "document.querySelector('.asset-tile')";
const STATES = ["queued", "running", "waiting-for-you", "blocked", "done", "failed"];

type Queued = { batch: Record<string, unknown> };

const queued = (world: World, name: string): Queued | undefined => {
  try {
    return JSON.parse(readFileSync(join(world.store, "_pipeline", "queue", `${name}.json`), "utf8")) as Queued;
  } catch {
    return undefined;
  }
};

async function eventually(condition: () => boolean, what: string) {
  for (let i = 0; i < 100; i++) {
    if (condition()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`timed out waiting for ${what}`);
}

function lanternWorld(): { world: World; config: string } {
  const world = makeWorld();
  const front = writePng(scratchFolder(), "front", 96, 96, (x, y) => [x * 2, y * 2, 160, 255]);
  const lantern = { id: "lantern", kind: "prop", params: { concept: { seed: 7, copies: { "front.png": front } } } };
  const stages = [stage("concept"), stage("shape", { needs: ["concept"] })];
  assert.equal(addBatch(world, batch(world, "props-1", [lantern], stages)).code, 0);
  assert.equal(cli(world, "run").code, 0);
  const config = join(tempDir("dashboard-assets"), "dashboard.json");
  writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", store: world.store }] }));
  return { world, config };
}

describe("Assets: one grid with a stage strip per asset, and an asset panel", {
  skip: findChromium() ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let world: World;
  let base: string;
  let server: ChildProcess;
  let browser: Browser;

  before(async () => {
    let config: string;
    ({ world, config } = lanternWorld());
    ({ server, base } = await startDashboard(["--config", config]));
    browser = await Browser.launch(findChromium() as string);
    await browser.viewport(VIEWPORTS[0]);
  });

  after(async () => {
    await browser?.close();
    server?.kill();
  });

  test("a tile's strip has one cell per pipeline stage", async () => {
    const board = (await (await fetch(`${base}/p/demo/api/board`)).json()) as { columns: unknown[] };
    await browser.open(`${base}/p/demo/assets`, GRID);
    const cells = await browser.evaluate<number>(
      `document.querySelectorAll('.asset-tile[data-asset="lantern"] .stage-strip > *').length`,
    );
    assert.ok(board.columns.length > 0);
    assert.equal(cells, board.columns.length);
  });

  test("the state filters are a 6-segment control, and Queued, the last state token, waits under Filters", async () => {
    await browser.open(`${base}/p/demo/assets`, GRID);
    const tokens = await browser.evaluate<{ segments: string[]; folded: string[] }>(`({
      segments: [...document.querySelectorAll('.assets-bar > .segmented [data-filter="state"]')].map((b) => b.dataset.value),
      folded: [...document.querySelectorAll('details.asset-more-filters [data-filter="state"]')].map((b) => b.dataset.value),
    })`);
    assert.deepEqual(tokens, {
      segments: ["", "waiting-for-you", "running", "blocked", "failed", "done"],
      folded: ["queued"],
    });
    assert.deepEqual([...tokens.segments, ...tokens.folded].filter(Boolean).sort(), [...STATES].sort());
  });

  test("the old Gallery, All and Approved addresses land on Assets with their filter", async () => {
    await browser.open(`${base}/p/demo/gallery`, GRID);
    assert.equal(await browser.evaluate<string>("location.pathname"), "/p/demo/assets");
    await browser.open(`${base}/p/demo/review/all`, GRID);
    assert.equal(await browser.evaluate<string>("location.pathname + location.search"), "/p/demo/assets?filter=all");
    await browser.open(`${base}/p/demo/review/approved`, "document.querySelector('.filters')");
    assert.equal(
      await browser.evaluate<string>(
        `document.querySelector('[data-filter="status"][aria-pressed="true"]')?.dataset.value ?? ""`,
      ),
      "approved",
    );
  });

  test("the panel's links keep a preset review status", async () => {
    await browser.open(
      `${base}/p/demo/assets?filter=approved&asset=lantern`,
      "document.querySelector('.asset-panel .crumb a')",
    );
    const close = await browser.evaluate<string>(
      `document.querySelector('.asset-panel .crumb a').getAttribute('href')`,
    );
    assert.equal(new URL(close, base).searchParams.get("status"), "approved", close);
  });

  test("the asset panel shows each stage's files, provenance, rerun and run only", async () => {
    await browser.open(
      `${base}/p/demo/assets?asset=lantern&stage=batch-a`,
      "document.querySelector('.asset-step[data-step=\"concept\"] .stage-file')",
    );
    const shown = await browser.evaluate<{
      stages: string[];
      files: string[];
      provenance: boolean;
      rerun: boolean;
      only: boolean;
    }>(`(() => {
      const panel = document.querySelector('.asset-stage[data-stage="batch-a"] .asset-step[data-step="concept"]');
      return {
        stages: [...document.querySelectorAll('.asset-stages [data-stage]')].map((el) => el.dataset.stage),
        files: [...panel.querySelectorAll('.stage-file')].map((el) => el.textContent.trim()),
        provenance: Boolean(panel.querySelector('details.provenance')),
        rerun: Boolean(panel.querySelector('[data-action="rerun"][data-stage="concept"]')),
        only: Boolean(panel.querySelector('[data-action="stage-only"][data-stage="concept"]')),
      };
    })()`);
    const board = (await (await fetch(`${base}/p/demo/api/board`)).json()) as { columns: { id: string }[] };
    assert.deepEqual(
      shown.stages,
      board.columns.map((column) => column.id),
    );
    assert.ok(
      shown.files.some((name) => name.includes("front.png")),
      JSON.stringify(shown.files),
    );
    assert.ok(shown.provenance && shown.rerun && shown.only, JSON.stringify(shown));
  });

  test("the panel says when the steps cannot be loaded", async () => {
    await browser.open(`${base}/p/demo/assets`, GRID);
    await browser.evaluate(`(() => {
      const real = window.fetch;
      window.fetch = (url, init) => String(url).includes("/api/steps") ? Promise.resolve(new Response("", { status: 500 })) : real(url, init);
      document.querySelector('.asset-tile[data-asset="lantern"]').click();
    })()`);
    await browser.until(
      "document.querySelector('.asset-panel [role=alert]')?.textContent.includes('could not be loaded')",
      "the panel to report the failed steps",
    );
  });

  test("on a phone the asset panel comes before the grid", async () => {
    await browser.viewport(VIEWPORTS.find((v) => v.name === "phone-360") as (typeof VIEWPORTS)[number]);
    try {
      await browser.open(`${base}/p/demo/assets?asset=lantern`, "document.querySelector('.asset-panel h2')");
      const above = await browser.evaluate<boolean>(
        "document.querySelector('.asset-panel').getBoundingClientRect().top < document.querySelector('.asset-tile').getBoundingClientRect().top",
      );
      assert.ok(above);
    } finally {
      await browser.viewport(VIEWPORTS[0]);
    }
  });

  test("rerun from the panel queues the same job as batch rerun", async () => {
    const rerun = `.asset-step[data-step="concept"] [data-action="rerun"]`;
    await browser.open(`${base}/p/demo/assets?asset=lantern&stage=batch-a`, `document.querySelector('${rerun}')`);
    await browser.evaluate(`document.querySelector('${rerun}').click()`);
    await browser.until(`document.querySelector('dialog[open] input[name="param:seed"]')`, "the rerun params");
    await browser.evaluate(`document.querySelector('dialog[open] input[name="param:seed"]').value = "8"`);
    await browser.confirm("the rerun");
    await eventually(() => queued(world, RERUN) !== undefined, "the rerun to be queued");

    const other = lanternWorld();
    const done = spawnSync(
      process.execPath,
      [LAUNCH, "batch", "rerun", "lantern", "concept", "--set", "seed=8", "--config", other.config, "--json"],
      { env: other.world.env, encoding: "utf8", timeout: 120_000 },
    );
    assert.equal(done.status, 0, `${done.stdout}\n${done.stderr}`);
    const strip = (job: Queued | undefined) =>
      JSON.stringify(job?.batch ?? {}).replace(/thurcast-(runner|mesh)-[A-Za-z0-9]+/g, "$1-fixture");
    assert.equal(strip(queued(world, RERUN)), strip(queued(other.world, RERUN)));
  });
});
