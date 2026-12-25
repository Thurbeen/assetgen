import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { scratchFolder, writePng } from "../../core/test/mesh/shapes.ts";
import {
  addBatch,
  batch,
  cli,
  makeWorld,
  readManifestJson,
  review,
  stage,
  tempDir,
} from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const DESKTOP = VIEWPORTS.find((v) => v.name === "desktop") as Viewport;
const PHONE = VIEWPORTS.find((v) => v.name === "phone-360") as Viewport;
const ROWS = "document.querySelectorAll('#runs .run-asset')";
const ROW_STATES = `[...${ROWS}].map((row) => row.dataset.runAsset + ": " + row.querySelector('.state-chip').dataset.state)`;
const DRAWN = `[...${ROWS}].map((row) => { const img = row.querySelector('.pic img'); return row.dataset.runAsset + ": " + Boolean(img && img.complete && img.naturalWidth > 0); })`;

describe("Activity: what needs someone comes first, with its picture", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let dashboard: { server: ChildProcess; base: string };

  before(async () => {
    const world = makeWorld();
    const picture = writePng(scratchFolder(), "front", 48, 48, (x, y) => [x * 4, y * 4, 140, 255]);
    const drawn = (id: string, more: object = {}) => ({
      id,
      kind: "prop",
      params: { concept: { copies: { "concept.png": picture }, ...more } },
    });
    const assets = [drawn("anvil"), drawn("barrel"), drawn("crate", { fail: "the worker ran out of memory" })];
    assert.equal(addBatch(world, batch(world, "props-1", assets, [stage("concept", { gate: "owner" })])).code, 0);
    cli(world, "run");
    const outputs = readManifestJson(world, "anvil").rounds.r1?.stages.concept?.outputs ?? {};
    review(world, [{ asset: "anvil", stage: "concept", decision: "approved", outputs }]);
    const finalOnly = { id: "drum", kind: "prop", params: { final: { copies: { "final.png": picture } } } };
    assert.equal(
      addBatch(world, { ...batch(world, "final-1", [finalOnly], [stage("final")]), round: "final-1" }).code,
      0,
    );
    cli(world, "run");
    const config = join(tempDir("activity-needs-first"), "dashboard.json");
    writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", name: "Demo", store: world.store }] }));
    dashboard = await startDashboard(["--config", config]);
    browser = await Browser.launch(chromium as string);
  });

  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  for (const viewport of [DESKTOP, PHONE])
    test(`on ${viewport.name}, the failed asset leads, then the one waiting for you, then the done one`, async () => {
      await browser.viewport(viewport);
      await browser.open(`${dashboard.base}/p/demo/activity`, `${ROWS}.length === 4`);
      assert.deepEqual(await browser.evaluate<string[]>(ROW_STATES), [
        "crate: failed",
        "barrel: waiting-for-you",
        "anvil: done",
        "drum: done",
      ]);
      assert.equal(
        await browser.evaluate<string>("document.querySelector('main .head-counts').textContent.trim()"),
        "1 failed · 1 waiting for you",
      );
      assert.equal(
        await browser.evaluate<number>("document.documentElement.scrollWidth - document.documentElement.clientWidth"),
        0,
      );
    });

  test("a row shows the newest picture of its asset, a final image too, and a letter only when it has none", async () => {
    await browser.viewport(DESKTOP);
    await browser.open(`${dashboard.base}/p/demo/activity`, `${ROWS}.length === 4`);
    await browser.until(
      `[...document.querySelectorAll('#runs .run-asset .pic img')].every((img) => img.complete)`,
      "the pictures of the rows",
    );
    assert.deepEqual(await browser.evaluate<string[]>(DRAWN), [
      "crate: false",
      "barrel: true",
      "anvil: true",
      "drum: true",
    ]);
    assert.match(
      await browser.evaluate<string>(`document.querySelector('[data-run-asset="drum"] .pic img').src`),
      /final\/final-1\/final\.png/,
    );
  });
});
