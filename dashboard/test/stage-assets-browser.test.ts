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

  test("lists three assets and how many more, so the stage panel shows above the fold", async () => {
    await browser.open(
      `${dashboard.base}/p/demo/pipeline`,
      "document.querySelector('.stage-assets') && document.querySelector('.stage-panel')",
    );
    const lists = await browser.evaluate<{ shown: number; more: string; href: string }[]>(
      `[...document.querySelectorAll('.stage-assets')].map((ul) => ({ shown: ul.querySelectorAll('[data-asset]').length, more: ul.querySelector('.stage-assets-more')?.textContent ?? '', href: ul.querySelector('.stage-assets-more a')?.getAttribute('href') ?? '' }))`,
    );
    const full = lists.find((list) => list.more);
    assert.ok(full, JSON.stringify(lists));
    assert.equal(full.shown, 3);
    assert.match(full.more, /and 5 more/);
    assert.match(full.href, /\/assets/);
    for (const list of lists) assert.ok(list.shown <= 3, JSON.stringify(list));
    const top = await browser.evaluate<number>(`document.querySelector('.stage-panel').getBoundingClientRect().top`);
    assert.ok(top < DESKTOP.height, `the stage panel starts at ${top}px`);
  });
});
