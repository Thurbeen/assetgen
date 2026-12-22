import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { cube, scratchFolder, writeGlb, writePng } from "../../core/test/mesh/shapes.ts";
import { addBatch, batch, cli, makeWorld, stage, tempDir } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const DESKTOP = VIEWPORTS.find((v) => v.name === "desktop") as Viewport;
const PHONE = VIEWPORTS.find((v) => v.name === "phone-360") as Viewport;
const MODELLED = "lantern-a";
const UNMODELLED = "lantern-b";
const HERO = ".asset-panel .asset-hero [data-turntable]";
const CANVAS = `document.querySelector('${HERO} canvas')`;
const STILL = `document.querySelector('${HERO} img')`;
const TURNING = `document.querySelector('${HERO} .turntable-view')?.dataset.turning`;

describe("Assets: the inspector turns the finished model on the lit stage", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let dashboard: { server: ChildProcess; base: string };
  let page: string;

  const reducedMotion = (on: boolean) =>
    browser.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: on ? "reduce" : "no-preference" }],
    });

  const inspect = async (asset: string, ready: string) => {
    await browser.open(page, "document.querySelector('.asset-tile')");
    await browser.evaluate(`document.querySelector('.asset-tile[data-asset="${asset}"]').click()`);
    await browser.until(ready, `the inspector of ${asset}`, 15000);
  };

  before(async () => {
    const world = makeWorld();
    const folder = scratchFolder();
    const front = writePng(folder, "front", 48, 48, (x, y) => [x * 4, y * 4, 140, 255]);
    const model = await writeGlb(folder, "box", [cube()]);
    const assets = [
      {
        id: MODELLED,
        kind: "prop",
        params: { concept: { copies: { "concept.png": front } }, game: { copies: { "model.glb": model } } },
      },
      { id: UNMODELLED, kind: "prop", params: { concept: { copies: { "concept.png": front } }, game: {} } },
    ];
    const stages = [stage("concept"), stage("game", { needs: ["concept"] })];
    assert.equal(addBatch(world, batch(world, "props-1", assets, stages)).code, 0);
    assert.equal(cli(world, "run").code, 0);
    const config = join(tempDir("dashboard-turntable"), "dashboard.json");
    writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", name: "Demo", store: world.store }] }));
    dashboard = await startDashboard(["--config", config]);
    page = `${dashboard.base}/p/demo/assets`;
    browser = await Browser.launch(chromium as string, { webgl: true });
  });

  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  for (const viewport of [DESKTOP, PHONE])
    test(`an asset with a finished model turns on the stage, and a toggle shows the stills, at ${viewport.name}`, async () => {
      await browser.viewport(viewport);
      await reducedMotion(false);
      await inspect(MODELLED, CANVAS);
      await browser.until(`${TURNING} === "true"`, "the model to turn");
      await browser.evaluate(`document.querySelector('.asset-hero [data-action="hero-view"]').click()`);
      await browser.until(`${STILL} && !${CANVAS}`, "the still view");
      await browser.evaluate(`document.querySelector('.asset-hero [data-action="hero-model"]').click()`);
      await browser.until(CANVAS, "the model again");
    });

  test("an asset with no model shows its still view and no model toggle", async () => {
    await browser.viewport(DESKTOP);
    await inspect(UNMODELLED, STILL);
    assert.equal(await browser.evaluate<boolean>(`Boolean(${CANVAS})`), false);
    assert.equal(
      await browser.evaluate<boolean>(`Boolean(document.querySelector('.asset-hero [data-action="hero-model"]'))`),
      false,
    );
  });

  test("the model stops turning under reduced motion and when the stage is off screen", async () => {
    await browser.viewport(DESKTOP);
    await reducedMotion(true);
    await inspect(MODELLED, CANVAS);
    await browser.until(`document.querySelector('${HERO} .turntable-view')?.dataset.loaded === "true"`, "the model");
    assert.equal(await browser.evaluate<string>(TURNING), "false");
    await reducedMotion(false);
    await browser.until(`${TURNING} === "true"`, "the model to turn once motion is allowed");
    await browser.evaluate(`document.querySelector('${HERO} .turntable-view').style.transform = "translateY(-200vh)"`);
    await browser.until(`${TURNING} === "false"`, "the model to stop off screen");
  });

  test("closing the inspector frees the viewer and its WebGL context", async () => {
    await browser.viewport(DESKTOP);
    await reducedMotion(false);
    await inspect(MODELLED, CANVAS);
    await browser.evaluate(`window.heldCanvas = ${CANVAS}`);
    await browser.key("Escape");
    await browser.until("!document.querySelector('.asset-panel')", "Escape to close the inspector");
    await browser.until(
      "!document.querySelector('.turntable-view') && window.heldCanvas.getContext('webgl2').isContextLost()",
      "the viewer to be freed",
    );
  });

  test("the grid loads no model viewer", async () => {
    await browser.viewport(DESKTOP);
    await browser.open(page, "document.querySelector('.asset-tile')");
    const loaded = await browser.evaluate<string[]>(
      "performance.getEntriesByType('resource').map((e) => e.name).filter((n) => /three|\\.glb/.test(n))",
    );
    assert.deepEqual(loaded, []);
  });
});
