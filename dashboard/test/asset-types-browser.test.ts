import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { after, before, describe, test } from "node:test";
import { cube, scratchFolder, writeGlb, writePng } from "../../core/test/mesh/shapes.ts";
import { batch, stage } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { answer, emptyProject, fileOf } from "./command-support.ts";
import { startDashboard } from "./dashboard-server.ts";
import { standInBlender } from "./model-store.ts";

const chromium = findChromium();
const DESKTOP = VIEWPORTS.find((v) => v.name === "desktop") as Viewport;
const PHONE = VIEWPORTS.find((v) => v.name === "phone-360") as Viewport;

const KINDS = { "clay-lantern": "item", "lamp-badge": "icon", "oak-crate": "item" };
const MODELLED = "oak-crate";
const BOTH_WAIT = "clay-lantern";
const MODEL_ONLY = "tin-robot";

const TILES = `[...document.querySelectorAll('.asset-tile')].map((tile) => tile.dataset.asset)`;
const TABS = `[...document.querySelectorAll('.asset-types [data-type]')].map((tab) => [tab.textContent.trim(), tab.getAttribute('aria-current') === 'true'])`;
const COUNTED = `document.querySelector('.asset-types')?.textContent.includes("…") === false`;
const REVIEW_TYPES = `[...document.querySelectorAll('.rv-types button')].map((b) => [b.textContent.trim(), b.getAttribute('aria-pressed') === 'true'])`;
const FILM = `[...document.querySelectorAll('.rv-film .inbox-item')].map((b) => b.dataset.asset).sort()`;
const MODEL = "document.querySelector('.asset-panel [data-turntable] canvas')";
const PICTURES = `[...document.querySelectorAll('.asset-tile .pic img')].map((i) => i.src)`;

describe("Assets and Review keep 2D pictures and 3D models apart", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let dashboard: { server: ChildProcess; base: string };
  let assets: string;
  let review: string;
  let addModels: () => void;

  before(async () => {
    const at = emptyProject();
    const outside = scratchFolder();
    const picture = writePng(outside, "drawing", 48, 48, (x, y) => [x * 4, y * 4, 140, 255]);
    const still = writePng(outside, "render", 48, 48, (x, y) => [200, x * 4, y * 4, 255]);
    const model = await writeGlb(outside, "crate", [cube()]);
    const listed = Object.entries(KINDS).map(([id, kind]) => ({
      id,
      kind,
      params: { concept: { copies: { "concept.png": picture } } },
    }));
    const spec = batch(at.world, "props-1", listed, [stage("concept", { gate: "owner" })]);
    answer(at, "batch", "add", fileOf("batch.json", spec));
    answer(at, "batch", "run", "props-1");
    addModels = () => {
      answer(at, "review", "approve", MODELLED, "r1", "concept");
      answer(at, "asset", "add-model", MODELLED, model, "--still", still);
      answer(at, "asset", "add-model", BOTH_WAIT, model, "--still", still);
      answer(at, "asset", "add-model", MODEL_ONLY, model, "--still", still, "--kind", "robot", "--picture", picture);
    };
    dashboard = await startDashboard(["--config", at.config], { env: { ...at.world.env, ...standInBlender().env } });
    assets = `${dashboard.base}/p/demo/assets`;
    review = `${dashboard.base}/p/demo/review`;
    browser = await Browser.launch(chromium as string, { webgl: true });
  });

  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  test("with no model, the 3D side says so and names the next step", async () => {
    await browser.viewport(DESKTOP);
    await browser.open(assets, `document.querySelector('.asset-tile') && ${COUNTED}`);
    assert.deepEqual(await browser.evaluate(TABS), [
      ["2D 3", true],
      ["3D 0", false],
    ]);
    await browser.evaluate("document.querySelector('.asset-types [data-type=\"3d\"]').click()");
    await browser.until("document.querySelector('.empty-state')", "the empty 3D side");
    assert.equal(await browser.evaluate("new URL(location).searchParams.get('type')"), "3d");
    const said = await browser.evaluate<string>("document.querySelector('.empty-state').textContent");
    assert.match(said, /No 3D model yet/);
    assert.match(said, /asset add-model/);
    addModels();
  });

  for (const viewport of [DESKTOP, PHONE])
    test(`each side lists its own assets with a count, at ${viewport.name}`, async () => {
      await browser.viewport(viewport);
      await browser.open(assets, `document.querySelectorAll('.asset-tile').length === 3 && ${COUNTED}`);
      assert.deepEqual(await browser.evaluate(TABS), [
        ["2D 3", true],
        ["3D 3", false],
      ]);
      assert.deepEqual(await browser.evaluate(TILES), Object.keys(KINDS));
      await browser.open(`${assets}?type=3d`, `document.querySelectorAll('.asset-tile').length === 3 && ${COUNTED}`);
      assert.deepEqual(await browser.evaluate(TILES), [BOTH_WAIT, MODELLED, MODEL_ONLY]);
      assert.equal(await browser.evaluate("document.getElementById('asset-search').placeholder"), "Search 3 assets");
      const pictures = await browser.evaluate<string[]>(PICTURES);
      assert.ok(
        pictures.every((path) => path.includes("/model.glb?")),
        `a 3D tile asks for the preview of its model: ${pictures}`,
      );
      assert.ok(await browser.evaluate("document.documentElement.scrollWidth <= innerWidth"), "no sideways scroll");
    });

  test("the kind narrows both sides and stays in the address", async () => {
    await browser.viewport(DESKTOP);
    await browser.open(`${assets}?kind=item`, `document.querySelectorAll('.asset-tile').length === 2 && ${COUNTED}`);
    assert.deepEqual(await browser.evaluate(TABS), [
      ["2D 2", true],
      ["3D 2", false],
    ]);
    assert.ok(await browser.evaluate("Boolean(document.querySelector('.assets-bar > #asset-kind'))"), "kind in view");
    await browser.evaluate("document.querySelector('.asset-types [data-type=\"3d\"]').click()");
    await browser.until(`${TILES}.join() === "${BOTH_WAIT},${MODELLED}"`, "the 3D items");
    assert.equal(await browser.evaluate("location.search"), "?kind=item&type=3d");
  });

  test("a side with no match points to the side that has one", async () => {
    await browser.open(`${assets}?kind=robot`, "document.querySelector('.other-type')");
    await browser.evaluate("document.querySelector('.other-type').click()");
    await browser.until(`${TILES}.join() === "${MODEL_ONLY}"`, "the robot on the 3D side");
  });

  test("a picture and its model open from each other, and the mark on a tile opens the other side", async () => {
    const mark = `document.querySelector('.asset-cell:has([data-asset="${MODELLED}"]) .other-side')`;
    await browser.open(`${assets}?type=2d`, mark);
    assert.equal(await browser.evaluate(`${mark}.textContent.trim()`), "3D too");
    await browser.evaluate(`${mark}.click()`);
    await browser.until(MODEL, "the turning model", 15_000);
    assert.equal(await browser.evaluate("new URL(location).searchParams.get('type')"), "3d");
    await browser.evaluate(`document.querySelector('.asset-hero [data-action="hero-view"]').click()`);
    await browser.until("document.querySelector('.asset-hero img')", "the picture it was made from");
    await browser.open(`${assets}?asset=${MODELLED}`, "document.querySelector('.asset-hero img')");
    assert.equal(await browser.evaluate(`Boolean(${MODEL})`), false, "the 2D side opens on the picture");
    await browser.evaluate(`document.querySelector('.asset-hero [data-action="hero-model"]').click()`);
    await browser.until(MODEL, "its model", 15_000);
  });

  test("Review shows all that waits, and 2D or 3D alone when asked, also after a reload", async () => {
    await browser.viewport(DESKTOP);
    await browser.open(review, "document.querySelector('.rv-types')");
    assert.deepEqual(await browser.evaluate(REVIEW_TYPES), [
      ["All 5", true],
      ["2D 2", false],
      ["3D 3", false],
    ]);
    await browser.evaluate("document.querySelector('.rv-types [data-value=\"3d\"]').click()");
    await browser.until("location.search.includes('type=3d')", "the address to keep the type");
    await browser.open(`${review}?type=3d&asset=${MODELLED}`, "document.querySelector('.rv-film')");
    assert.deepEqual(await browser.evaluate(FILM), [BOTH_WAIT, MODELLED, MODEL_ONLY]);
    assert.equal(await browser.evaluate("document.querySelector('.rv-count').textContent"), "3 of 3");
    await browser.open(`${review}?type=2d&asset=lamp-badge`, "document.querySelector('.rv-film')");
    assert.deepEqual(await browser.evaluate(FILM), ["clay-lantern", "lamp-badge"]);
  });

  test("an asset whose picture and model both wait shows both, and each is opened on its own", async () => {
    const GATE = "document.querySelector('.inbox-detail [data-stage]')?.dataset.stage";
    const model = `document.querySelector('.rv-film .inbox-item[data-asset="${BOTH_WAIT}"][data-key$="|game"]')`;
    await browser.open(`${review}?asset=${BOTH_WAIT}`, `${GATE} === "concept"`);
    await browser.open(`${review}?asset=${MODELLED}`, `${GATE} === "game" && ${model}`);
    await browser.evaluate(`${model}.click()`);
    await browser.until(`location.search.includes("${BOTH_WAIT}") && ${GATE} === "game"`, "the model of the asset");
    await browser.open(`${review}?type=3d&asset=${BOTH_WAIT}`, `${GATE} === "game"`);
    assert.deepEqual(await browser.evaluate(REVIEW_TYPES), [
      ["All 5", false],
      ["2D 2", false],
      ["3D 3", true],
    ]);
  });

  test("undo comes back to the model that was decided, not to the picture of its asset", async () => {
    const shown = "document.querySelector('.inbox-detail h2')?.textContent";
    const GATE = "document.querySelector('.inbox-detail [data-stage]')?.dataset.stage";
    await browser.evaluate("localStorage.setItem('review-mode:demo', 'one')");
    await browser.open(`${review}?list=owner%20approval`, `${GATE} === "game"`);
    await browser.evaluate(
      `document.querySelector('.rv-film .inbox-item[data-asset="${BOTH_WAIT}"][data-key$="|game"]').click()`,
    );
    await browser.until(`${shown} === "${BOTH_WAIT}"`, "the model of the asset");
    await browser.key("a");
    await browser.until(`${shown} !== "${BOTH_WAIT}"`, "the next model");
    await browser.key("z");
    await browser.until(`${shown} === "${BOTH_WAIT}"`, "the asset again");
    assert.equal(await browser.evaluate(GATE), "game");
  });

  test("undo comes back to the newer of two waiting models when the address opened it", async () => {
    const at = emptyProject();
    for (const name of ["model-1", "model-2"]) {
      const files = [`${name}.glb`, `${name}.png`];
      const game = stage("game", { gate: "owner", params: { files } });
      answer(at, "batch", "add", fileOf(`${name}.json`, batch(at.world, name, ["vase"], [game])));
      answer(at, "batch", "run", name);
    }
    const other = await startDashboard(["--config", at.config]);
    const ROUND = "document.querySelector('.inbox-detail [data-stage]')?.dataset.round";
    try {
      await browser.viewport(DESKTOP);
      await browser.open(`${other.base}/p/demo/review?asset=vase&batch=model-2`, `${ROUND} === "r1-2"`);
      await browser.key("a");
      await browser.until(`!${ROUND}`, "the decision to be held");
      await browser.key("z");
      await browser.until(ROUND, "the asset again");
      assert.equal(await browser.evaluate(ROUND), "r1-2");
    } finally {
      other.server.kill();
    }
  });

  test("a model made by a step the pipeline does not name is the model of the asset", async () => {
    const at = emptyProject();
    const sculpt = stage("sculpt", { params: { files: ["vase.glb"] } });
    answer(at, "batch", "add", fileOf("sculpt.json", batch(at.world, "sculpt-1", ["vase"], [sculpt])));
    answer(at, "batch", "run", "sculpt-1");
    const other = await startDashboard(["--config", at.config]);
    try {
      for (const viewport of [DESKTOP, PHONE]) {
        await browser.viewport(viewport);
        await browser.open(`${other.base}/p/demo/assets?asset=vase`, "document.querySelector('.asset-hero')");
        await browser.until(
          `document.querySelector('.asset-hero [data-model]')?.dataset.model.endsWith("/sculpt/r1/vase.glb")`,
          `the model in the hero at ${viewport.name}`,
        );
      }
    } finally {
      other.server.kill();
    }
  });
});
