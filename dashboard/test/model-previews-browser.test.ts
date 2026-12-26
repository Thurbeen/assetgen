import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { cube, scratchFolder, writeGlb, writePng } from "../../core/test/mesh/shapes.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { answer, emptyProject, type Side } from "./command-support.ts";
import { type RunningDashboard, startDashboard } from "./dashboard-server.ts";
import {
  ADDED,
  BROKEN,
  DENSE,
  LOST,
  RENDERED,
  SECOND,
  type StandInBlender,
  standInBlender,
  storeOfModels,
} from "./model-store.ts";

const chromium = findChromium();
const sized = (name: string) => VIEWPORTS.find((v) => v.name === name) as Viewport;
const NOT_YET = "The picture, not the model yet";
const SCREENSHOTS = process.env.PREVIEW_SCREENSHOTS;

const tile = (asset: string) => `document.querySelector('.asset-tile[data-asset="${asset}"]')`;
const source = (place: string) => `${place}?.querySelector('img')?.getAttribute('src')`;
const says = (place: string) => `(${place}?.querySelector('.preview-says')?.textContent ?? "")`;
const boardsAsked = `performance.getEntriesByType('resource').filter(({ name }) => name.endsWith('/api/board')).length`;
const IS_QUIET = `performance.now() - Math.max(...performance.getEntriesByType('resource').map(({ responseEnd }) => responseEnd)) > 1000`;
const isDrawn = (place: string) =>
  `${place}?.querySelector('img')?.complete && ${place}.querySelector('img').naturalWidth > 1`;
const FITS = "document.documentElement.scrollWidth <= innerWidth";

for (const viewport of [sized("laptop"), sized("phone-390")])
  describe(`the preview of a 3D model on every card, at ${viewport.width}`, {
    skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
  }, () => {
    let at: Side;
    let blender: StandInBlender;
    let browser: Browser;
    let dashboard: RunningDashboard;
    let page: string;

    const shoot = async (name: string) => {
      if (!SCREENSHOTS) return;
      const { data } = await browser.send("Page.captureScreenshot", { format: "png" });
      mkdirSync(SCREENSHOTS, { recursive: true });
      writeFileSync(join(SCREENSHOTS, `${name}-${viewport.width}.png`), Buffer.from(String(data), "base64"));
    };

    before(async () => {
      blender = standInBlender();
      at = await storeOfModels(blender);
      const { id } = answer<{ id: string }>(at, "idea", "add", "--title", "Lamps", "--note", "warm light");
      answer(at, "asset", "link", DENSE, "--use", id);
      answer(at, "asset", "link", BROKEN, "--use", id);
      dashboard = await startDashboard(["--config", at.config], { env: at.world.env });
      page = `${dashboard.base}/p/demo`;
      browser = await Browser.launch(chromium as string);
      await browser.viewport(viewport);
    });
    after(async () => {
      await browser?.close();
      dashboard?.server.kill();
    });

    test("a card shows the picture with the mark, then the still, without asking for the list again", async () => {
      blender.hold();
      await browser.open(`${page}/assets?type=3d`, isDrawn(tile(DENSE)));
      assert.equal(await browser.evaluate(says(tile(DENSE))), NOT_YET);
      assert.equal(
        await browser.evaluate(says(tile(LOST))),
        "The picture, not the model: the model file is not on this computer",
      );
      assert.match(await browser.evaluate(says(tile(ADDED))), /^No preview of the model yet/);
      assert.ok(await browser.evaluate(`Boolean(${tile(ADDED)}.querySelector('.pic-blank'))`), "a placeholder");
      assert.ok(await browser.evaluate(FITS), "no sideways scroll");
      await shoot("assets-before");
      await browser.until(IS_QUIET, "the page to have loaded all it needs");
      const asked = await browser.evaluate<number>(boardsAsked);
      blender.release();
      for (const asset of [DENSE, SECOND, RENDERED]) {
        await browser.evaluate(`${tile(asset)}.scrollIntoView({ block: "center" })`);
        await browser.until(`${source(tile(asset))}?.includes('&still=')`, `the still of ${asset}`, 20_000);
        assert.equal(await browser.evaluate(says(tile(asset))), "");
      }
      assert.equal(await browser.evaluate(boardsAsked), asked, "the list was not asked for again");
    });

    test("a model that brought a still and one that did not have the same ground, in light and in dark", async () => {
      const ground = (place: string) => `(() => {
        const style = getComputedStyle(${place}.querySelector('img').parentElement);
        return style.backgroundColor + ' ' + style.backgroundImage;
      })()`;
      const film = (asset: string) => `document.querySelector('.rv-film .inbox-item[data-asset="${asset}"]')`;
      const seen = new Set<string>();
      for (const theme of ["light", "dark"]) {
        await browser.send("Emulation.setEmulatedMedia", {
          features: [{ name: "prefers-color-scheme", value: theme }],
        });
        await browser.open(
          `${page}/assets?type=3d`,
          `${isDrawn(tile(DENSE))} && Boolean(${tile(RENDERED)}?.querySelector('img'))`,
        );
        for (const asset of [DENSE, RENDERED]) seen.add(await browser.evaluate<string>(ground(tile(asset))));
        for (const asset of [DENSE, RENDERED]) {
          await browser.open(`${page}/review?type=3d&asset=${asset}`, `Boolean(${film(asset)}?.querySelector('img'))`);
          seen.add(await browser.evaluate<string>(ground(film(asset))));
        }
      }
      await browser.send("Emulation.setEmulatedMedia", { features: [] });
      assert.equal(seen.size, 1, [...seen].join("\n"));
      assert.match([...seen][0] ?? "", /radial-gradient/);
      await browser.open(`${page}/assets?type=3d`, isDrawn(tile(DENSE)));
    });

    test("every card says something: a still, or a picture or a placeholder with its reason", async () => {
      await browser.evaluate(`${tile(BROKEN)}.scrollIntoView()`);
      await browser.until(`${says(tile(BROKEN))}.includes('holds no mesh')`, "the reason of the broken model", 20_000);
      await browser.evaluate(`${tile(ADDED)}.scrollIntoView()`);
      await browser.until(
        `${source(tile(ADDED))}?.includes('&still=') && ${isDrawn(tile(ADDED))}`,
        "the still of the added model",
        20_000,
      );
      const silent = `[...document.querySelectorAll('.asset-tile')].filter((one) => !one.querySelector('img') && !one.querySelector('.preview-says')).length`;
      assert.equal(await browser.evaluate(silent), 0);
      await shoot("assets-after");
    });

    test("Review and the Ideas panel show the same preview", async () => {
      const shown = await browser.evaluate<string>(source(tile(DENSE)));
      const film = `document.querySelector('.rv-film .inbox-item[data-asset="${DENSE}"]')`;
      await browser.open(`${page}/review?type=3d&asset=${DENSE}`, film);
      const [withoutVersion, version] = (await browser.evaluate<string>(source(film))).split("&v=");
      assert.equal(withoutVersion, shown);
      assert.ok(version, "the film names the files a decision counts for");
      const broken = `document.querySelector('.rv-film .inbox-item[data-asset="${BROKEN}"]')`;
      assert.match(
        await browser.evaluate(`${broken}.getAttribute('aria-label')`),
        /The picture, not the model: Blender/,
      );
      assert.equal(await browser.evaluate(`${broken}.querySelector('.film-says').textContent`), "picture");
      await shoot("review");
      const card = (asset: string) =>
        `[...document.querySelectorAll('.idea-assets .asset-tile')].find((one) => one.querySelector('.asset-name').textContent === '${asset}')`;
      await browser.open(`${page}/ideas`, source(card(DENSE)));
      assert.equal(await browser.evaluate(source(card(DENSE))), shown);
      assert.match(await browser.evaluate(says(card(BROKEN))), /^The picture, not the model: Blender/);
      const spills = `[...document.querySelectorAll('.idea-assets .asset-tile')].filter((one) => one.scrollHeight > one.clientHeight + 1).length`;
      assert.equal(await browser.evaluate(spills), 0, "the words fit the card");
      assert.ok(await browser.evaluate(FITS), "no sideways scroll");
      await browser.evaluate(`${card(BROKEN)}.scrollIntoView({ block: 'center' })`);
      await shoot("ideas");
    });
  });

describe("a 3D model in the grid of Review", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  const WITH_PICTURE = "brass-gong";
  const WITHOUT_PICTURE = "iron-hinge";
  const gridTile = (asset: string) => `document.querySelector('.rv-tile[data-asset="${asset}"]')`;
  const mark = (asset: string) => `(${gridTile(asset)}?.querySelector('.rv-tile-says')?.textContent ?? "")`;
  let blender: StandInBlender;
  let browser: Browser;
  let dashboard: RunningDashboard;
  let store: string;

  before(async () => {
    blender = standInBlender();
    blender.hold();
    const at = emptyProject();
    Object.assign(at.world.env, blender.env);
    store = at.world.store;
    const outside = scratchFolder();
    const model = await writeGlb(outside, "model", [cube()]);
    const drawing = writePng(outside, "drawing", 48, 48, () => [90, 140, 60, 255]);
    const still = writePng(outside, "still", 48, 48, () => [250, 250, 250, 255]);
    const recorded = ["--still", still, "--kind", "prop"];
    answer(at, "asset", "add-model", WITH_PICTURE, model, ...recorded, "--picture", drawing);
    answer(at, "asset", "add-model", WITHOUT_PICTURE, model, ...recorded);
    dashboard = await startDashboard(["--config", at.config], { env: at.world.env });
    browser = await Browser.launch(chromium as string);
    await browser.viewport(sized("laptop"));
    const review = `${dashboard.base}/p/demo/review?type=3d`;
    await browser.open(review, "document.querySelector('.rv-stage, .rv-tile')");
    await browser.evaluate(`localStorage.setItem("review-mode:demo", "grid")`);
    await browser.open(review, gridTile(WITH_PICTURE));
  });
  after(async () => {
    blender.release();
    await browser?.close();
    dashboard?.server.kill();
  });

  test("a tile says when it does not show the model", async () => {
    await browser.until(`${mark(WITH_PICTURE)} === "picture"`, "the mark of the picture");
    assert.equal(await browser.evaluate(`${gridTile(WITH_PICTURE)}.title`), `${WITH_PICTURE}: ${NOT_YET}`);
    assert.equal(await browser.evaluate(mark(WITHOUT_PICTURE)), "no preview");
  });

  test("a tile keeps no still of the model that was there before", async () => {
    blender.release();
    for (const asset of [WITH_PICTURE, WITHOUT_PICTURE])
      await browser.until(`${source(gridTile(asset))}?.includes('&still=')`, `the still of ${asset}`, 20_000);
    assert.equal(await browser.evaluate(mark(WITH_PICTURE)), "");
    const file = join(store, WITHOUT_PICTURE, "manifest.json");
    const manifest = readFileSync(file, "utf8");
    const [, path = "", sha = ""] = /"([^"]+\/[^"]+\.glb)": "([0-9a-f]{64})"/.exec(manifest) ?? [];
    rmSync(join(store, WITHOUT_PICTURE, path));
    writeFileSync(file, manifest.replaceAll(sha, "0".repeat(64)));
    await browser.until(`${mark(WITHOUT_PICTURE)} === "no preview"`, "the tile to say so", 20_000);
    assert.equal(await browser.evaluate(`${gridTile(WITHOUT_PICTURE)}.querySelector('img')`), null);
  });
});
