import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { addBatch, batch, cli, makeWorld, stage, tempDir } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const DESKTOP = VIEWPORTS.find((v) => v.name === "desktop") as (typeof VIEWPORTS)[number];
const ASSETS = ["anvil", "bucket", "crate", "drum", "easel", "flask", "gong", "harp"];

describe("a stage with many assets on the Pipeline page", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let dashboard: { server: ChildProcess; base: string };

  before(async () => {
    const world = makeWorld();
    assert.equal(addBatch(world, batch(world, "drafts", ASSETS, [stage("concept", { gate: "owner" })])).code, 0);
    assert.equal(cli(world, "run").code, 0);
    const config = join(tempDir("dashboard-stage-assets"), "dashboard.json");
    writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", name: "Demo", store: world.store }] }));
    dashboard = await startDashboard(["--config", config]);
    browser = await Browser.launch(chromium as string);
    await browser.viewport(DESKTOP);
  });

  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  test("a station shows three pictures and how many more, and the panel says how many are here now", async () => {
    await browser.open(`${dashboard.base}/p/demo/pipeline`, "document.querySelector('.station .station-pics .pic')");
    const stations = await browser.evaluate<{ row: string; shown: number; more: string }[]>(
      `[...document.querySelectorAll('.station')].map((s) => ({ row: s.dataset.row, shown: s.querySelectorAll('.station-pics .pic').length, more: s.querySelector('.station-pics .more')?.textContent ?? '' }))`,
    );
    const full = stations.find((s) => s.more);
    assert.ok(full, JSON.stringify(stations));
    assert.equal(full.shown, 3);
    assert.equal(full.more, "+5");
    for (const s of stations) assert.ok(s.shown <= 3, JSON.stringify(s));
    await browser.evaluate(`document.querySelector('[data-row="${full.row}"] [data-action="stage-pick"]').click()`);
    await browser.until(
      `document.querySelector('.stage-panel .stage-here a.btn[href]')`,
      "the stage panel and its list",
    );
    const here = await browser.evaluate<{ text: string; href: string; top: number }>(`(() => {
      const here = document.querySelector('.stage-panel .stage-here');
      return { text: here.textContent, href: here.querySelector('a.btn')?.getAttribute('href') ?? '', top: document.querySelector('.stage-panel').getBoundingClientRect().top };
    })()`);
    assert.match(here.text, /8 here now/);
    assert.match(here.href, /\/assets/);
    assert.ok(here.top < DESKTOP.height, `the stage panel starts at ${here.top}px`);
  });
});
