import { shownNow } from "./command-support.ts";
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { after, before, describe, test } from "node:test";
import { scratchFolder, writePng } from "../../core/test/mesh/shapes.ts";
import { batch, stage } from "../../core/test/runner/support.ts";
import { keep } from "./asset-current-support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { answer, emptyProject, fileOf } from "./command-support.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const DESKTOP = VIEWPORTS.find(({ name }) => name === "desktop") as Viewport;
const sourceOf = (selector: string) => `decodeURIComponent(document.querySelector('${selector}')?.src ?? '')`;

describe("the pages of an asset with a kept version and a newer one that waits", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let dashboard: { server: ChildProcess; base: string };

  before(async () => {
    const at = emptyProject();
    const folder = scratchFolder();
    const draw = (name: string, round: string, level: number) => {
      const copies = { "concept.png": writePng(folder, name, 48, 48, () => [level, 120, 60, 255]) };
      const stages = [stage("concept", { gate: "owner", params: { copies } })];
      answer(at, "batch", "add", fileOf(`${name}.json`, batch(at.world, name, ["lantern"], stages, { round })));
      answer(at, "batch", "run", name);
    };
    const waits = stage("concept", {
      gate: "owner",
      params: { copies: { "concept.png": writePng(folder, "anvil", 48, 48, () => [90, 90, 90, 255]) } },
    });
    answer(at, "batch", "add", fileOf("anvil.json", batch(at.world, "props-3", ["anvil"], [waits])));
    answer(at, "batch", "run", "props-3");
    draw("props-1", "r1", 60);
    answer(at, "review", "approve", "lantern", "r1", "concept", ...shownNow(at, "lantern", "concept"));
    draw("props-2", "r2", 200);
    keep(at, 1);
    dashboard = await startDashboard(["--config", at.config]);
    browser = await Browser.launch(chromium as string);
    await browser.viewport(DESKTOP);
  });

  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  test("the next decision shows the picture that waits, not the kept one", async () => {
    await browser.open(`${dashboard.base}/p/demo/pipeline`, "document.querySelector('.next-decision .pic img')");
    assert.equal(await browser.evaluate("document.querySelector('.next-decision h2').textContent"), "lantern");
    assert.match(await browser.evaluate<string>(sourceOf(".next-decision .pic img")), /\/r2\//);
  });

  test("the list of assets and the opened asset show the kept version", async () => {
    await browser.open(
      `${dashboard.base}/p/demo/assets`,
      "document.querySelector('.asset-tile[data-asset=\"lantern\"] img')",
    );
    assert.match(await browser.evaluate<string>(sourceOf('.asset-tile[data-asset="lantern"] img')), /\/r1\//);
    await browser.open(`${dashboard.base}/p/demo/assets?asset=lantern`, "document.querySelector('.asset-hero img')");
    assert.match(await browser.evaluate<string>(sourceOf(".asset-hero img")), /\/r1\//);
  });
});
