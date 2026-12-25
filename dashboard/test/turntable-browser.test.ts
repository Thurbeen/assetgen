import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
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
const CTRL = 2;
const RESET = `document.querySelector('.model-viewer [aria-label="Reset the view"]').click()`;
const UNMODELLED = "lantern-b";
const HERO = ".asset-panel .asset-hero [data-turntable]";
const CANVAS = `document.querySelector('${HERO} canvas')`;
const STILL = `document.querySelector('${HERO} img')`;
const VIEW = `document.querySelector('${HERO} .turntable-view')`;
const TURNING = `${VIEW}?.dataset.turning`;
const AZIMUTH = `Number(${VIEW}?.dataset.azimuth)`;
const VIEW_LABELS = `[...document.querySelectorAll('.asset-hero .gallery-views button')].map((b) => b.textContent.trim())`;
const VIEW_BUTTONS = `[...document.querySelectorAll('.asset-hero .gallery-views button')].map((b) => b.dataset.action)`;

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
    const side = asset === MODELLED ? "3d" : "2d";
    await browser.open(`${page}?type=${side}`, "document.querySelector('.asset-tile')");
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
    mkdirSync(join(world.store, "_pipeline"), { recursive: true });
    writeFileSync(
      join(world.store, "_pipeline", "coverage.json"),
      JSON.stringify({ rows: [{ id: MODELLED, kind: "prop", status: "covered", round: "r1", present: ["front"] }] }),
    );
    const config = join(tempDir("dashboard-turntable"), "dashboard.json");
    writeFileSync(
      config,
      JSON.stringify({
        projects: [{ id: "demo", name: "Demo", store: world.store, progress: { coverage: "_pipeline/coverage.json" } }],
      }),
    );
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

  test("keyboard users turn the model with the arrow keys, and it stays as they leave it", async () => {
    await browser.viewport(DESKTOP);
    await reducedMotion(false);
    await inspect(MODELLED, CANVAS);
    await browser.until(`${TURNING} === "true"`, "the model to turn");
    assert.equal(await browser.evaluate<number>(`${VIEW}.tabIndex`), 0);
    const label = await browser.evaluate<string>(`${VIEW}.getAttribute("aria-label")`);
    assert.match(label, /arrow keys/i);
    assert.doesNotMatch(label, /pinch/i);
    await browser.evaluate(`${VIEW}.focus()`);
    await browser.key("ArrowRight");
    await browser.until(`${TURNING} === "false"`, "the auto turn to wait for the keyboard");
    const turned = await browser.evaluate<number>(AZIMUTH);
    assert.ok(Number.isFinite(turned), "the stage tells how far the model is turned");
    await browser.key("ArrowRight");
    await browser.until(`${AZIMUTH} !== ${turned}`, "ArrowRight to turn the model");
    const right = await browser.evaluate<number>(AZIMUTH);
    await browser.key("ArrowLeft", CTRL);
    assert.equal(await browser.evaluate<number>(AZIMUTH), right, "Ctrl and an arrow are left to the browser");
    await browser.key("ArrowLeft");
    await browser.key("ArrowLeft");
    await browser.until(`${AZIMUTH} !== ${right}`, "ArrowLeft to turn the model back");
    const turn = (from: number, to: number) => ((to - from + 540) % 360) - 180;
    const left = await browser.evaluate<number>(AZIMUTH);
    assert.equal(turn(right, left), -2 * turn(turned, right), "ArrowLeft turns the other way");
    await browser.evaluate("document.activeElement.blur()");
    assert.equal(await browser.evaluate(TURNING), "false", "the model stays as it was left");
    await browser.evaluate(RESET);
    await browser.until(`${TURNING} === "true"`, "the auto turn to resume after a reset");
  });

  test("on a phone a vertical swipe on the model scrolls the page, a horizontal drag turns it", async () => {
    await browser.viewport(PHONE);
    await reducedMotion(true);
    await inspect(MODELLED, CANVAS);
    await browser.until(`${VIEW}?.dataset.loaded === "true"`, "the model");
    assert.equal(await browser.evaluate<string>(`getComputedStyle(${CANVAS}).touchAction`), "pan-y");
    const scroller = `(() => { let e = ${CANVAS}; while (e && !(e.scrollHeight > e.clientHeight && /auto|scroll/.test(getComputedStyle(e).overflowY))) e = e.parentElement; return e ?? document.scrollingElement; })()`;
    const centre = await browser.evaluate<{ x: number; y: number }>(
      `(() => { const r = ${CANVAS}.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
    );
    const azimuth = await browser.evaluate<number>(AZIMUTH);
    await browser.drag({ x: centre.x - 80, y: centre.y }, { x: centre.x + 80, y: centre.y });
    await browser.until(`${AZIMUTH} !== ${azimuth}`, "a horizontal drag to turn the model");
    const turned = await browser.evaluate<number>(AZIMUTH);
    const top = await browser.evaluate<number>(`${scroller}.scrollTop`);
    await browser.drag(centre, { x: centre.x, y: centre.y - 150 });
    await browser.until(`${scroller}.scrollTop > ${top}`, "the vertical swipe to scroll");
    assert.equal(await browser.evaluate<number>(AZIMUTH), turned, "a vertical swipe leaves the model still");
  });

  test("the view buttons show before the rounds load, keep their labels, and the focused model keeps focus", async () => {
    await browser.viewport(DESKTOP);
    await reducedMotion(false);
    await browser.open(`${page}?type=3d`, "document.querySelector('.asset-tile')");
    await browser.evaluate(
      "(() => { const real = window.fetch; window.fetch = (url, init) => String(url).includes('/api/asset?') ? new Promise((done) => { window.releaseRounds = () => done(real(url, init)); }) : real(url, init); })()",
    );
    await browser.evaluate(`document.querySelector('.asset-tile[data-asset="${MODELLED}"]').click()`);
    await browser.until(CANVAS, "the model before the rounds load");
    const before = await browser.evaluate<string[]>(VIEW_LABELS);
    assert.deepEqual(await browser.evaluate<string[]>(VIEW_BUTTONS), ["hero-model", "hero-view"]);
    await browser.until(`${VIEW}?.dataset.loaded === "true"`, "the model");
    await browser.evaluate(`${VIEW}.focus()`);
    await browser.key("ArrowRight");
    await browser.evaluate("window.releaseRounds()");
    await browser.until("document.querySelector('.asset-panel .asset-rounds')", "the rounds to load");
    assert.deepEqual(await browser.evaluate<string[]>(VIEW_LABELS), before, "the view buttons keep their labels");
    assert.ok(await browser.evaluate<boolean>(`document.activeElement === ${VIEW}`), "the model keeps focus");
    assert.equal(await browser.evaluate<string>(TURNING), "false", "the keys still drive the model after the repaint");
    const turned = await browser.evaluate<number>(AZIMUTH);
    await browser.key("ArrowRight");
    await browser.until(`${AZIMUTH} !== ${turned}`, "an arrow to turn the model after the repaint");
    assert.equal(await browser.evaluate<string>(TURNING), "false");
    await browser.evaluate("document.activeElement.blur()");
    assert.equal(await browser.evaluate(TURNING), "false", "the model stays as it was left");
    await browser.evaluate(RESET);
    await browser.until(`${TURNING} === "true"`, "the auto turn to resume after a reset");
  });

  test("an asset with no model shows its still view and no model toggle", async () => {
    await browser.viewport(DESKTOP);
    await inspect(UNMODELLED, STILL);
    assert.equal(await browser.evaluate<boolean>(`Boolean(${CANVAS})`), false);
    assert.equal(
      await browser.evaluate<boolean>(`Boolean(document.querySelector('.asset-hero [data-action="hero-model"]'))`),
      false,
    );
    assert.deepEqual(await browser.evaluate<string[]>(VIEW_BUTTONS), [], "one view needs no view button");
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

  test("the link to a model file wins over a picked still", async () => {
    const link = "document.querySelector('.stage-model')";
    await browser.viewport(DESKTOP);
    await browser.open(`${page}?type=3d&stage=finish&asset=${MODELLED}`, `${CANVAS} && ${link}`);
    await browser.evaluate("document.querySelector('[data-action=hero-view]').click()");
    await browser.until(`!(${CANVAS})`, "the still");
    await browser.evaluate(`${link}.click()`);
    await browser.until(CANVAS, "the model");
    await browser.evaluate("document.querySelector('[data-action=hero-view]').click()");
    await browser.until(`!(${CANVAS})`, "the still again");
    await browser.evaluate(`${link}.click()`);
    await browser.until(CANVAS, "the model again");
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
