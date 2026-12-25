import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
import { after, before, describe, test } from "node:test";
import { cube, grid, scratchFolder, writeGlb, writePng } from "../../core/test/mesh/shapes.ts";
import { batch, stage } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { answer, emptyProject, fileOf } from "./command-support.ts";
import { startDashboard } from "./dashboard-server.ts";
import { BODY, CLIP, LAMP, writeRiggedModel } from "../../core/test/mesh/rigged.ts";
import { decodePng } from "../src/thumbnail.ts";

const chromium = findChromium();
const DESKTOP = VIEWPORTS.find((v) => v.name === "desktop") as Viewport;
const PHONE = VIEWPORTS.find((v) => v.name === "phone-360") as Viewport;
const SHIFT = 8;

const RIGGED = "desk-robot";
const PLAIN = "grey-crate";
const DENSE = "fine-net";
const DENSE_CELLS = 340;
const TURN_FOR_MS = 4000;
const REDONE = "old-lamp";
const FILLS = `(() => { const r = document.querySelector('.model-viewer')?.getBoundingClientRect(); return r?.width === innerWidth && r.height === innerHeight; })()`;

const VIEW = "document.querySelector('.turntable-view')";
const LOADED = `${VIEW}?.dataset.loaded === "true"`;
const AZIMUTH = `Number(${VIEW}.dataset.azimuth)`;
const DISTANCE = `Number(${VIEW}.dataset.distance)`;
const press = (label: string) =>
  `[...document.querySelectorAll('.model-viewer :is(button, summary)')].find((b) => (b.getAttribute('aria-label') ?? b.textContent.trim()) === ${JSON.stringify(label)})`;
const LABELS = `[...document.querySelectorAll('.mv-surface button')].map((b) => b.textContent.trim())`;
const FACTS = "document.querySelector('.mv-facts').textContent";

type Seen = { green: number; red: number; grey: number; any: number };

describe("the 3D viewer: views, surface, triangles, parts, skeleton and clips", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let dashboard: { server: ChildProcess; base: string };
  let assets: string;
  let review: string;

  const click = async (label: string) => {
    await browser.until(press(label), `the control ${label}`);
    await browser.evaluate(`${press(label)}.click()`);
  };

  const inspect = async (asset: string) => {
    await browser.open(`${assets}?type=3d&asset=${asset}`, LOADED);
    await browser.evaluate("document.fonts.ready.then(() => true)");
  };

  const seen = async (): Promise<Seen> => {
    const clip = await browser.evaluate<object>(
      `(() => { const r = document.querySelector('.turntable-view canvas').getBoundingClientRect(); return { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height, scale: 1 }; })()`,
    );
    const { data } = (await browser.send("Page.captureScreenshot", { format: "png", clip })) as { data: string };
    const bitmap = decodePng(Buffer.from(data, "base64"));
    assert.ok(bitmap);
    const count: Seen = { green: 0, red: 0, grey: 0, any: 0 };
    for (let at = 0; at < bitmap.pixels.length; at += bitmap.channels) {
      const [r = 0, g = 0, b = 0] = bitmap.pixels.subarray(at, at + 3);
      if (g > 60 && g > r * 1.5 && g > b * 1.5) count.green += 1;
      else if (r > 60 && r > g * 2 && r > b * 2) count.red += 1;
      else if (Math.max(r, g, b) > 90 && Math.max(r, g, b) - Math.min(r, g, b) < 40) count.grey += 1;
      if (Math.max(r, g, b) > 60) count.any += 1;
    }
    return count;
  };

  before(async () => {
    const at = emptyProject();
    const outside = scratchFolder();
    const still = writePng(outside, "render", 48, 48, (x, y) => [200, x * 4, y * 4, 255]);
    const models = {
      [RIGGED]: await writeRiggedModel(outside),
      [PLAIN]: await writeGlb(outside, "plain", [cube()]),
      [DENSE]: await writeGlb(outside, "dense", [grid(DENSE_CELLS)]),
      [REDONE]: await writeGlb(outside, "redone", [cube()]),
    };
    const rows = Object.entries(models).map(([id, model]) => ({
      id,
      kind: "prop",
      params: { game: { copies: { "model.glb": model, "still.png": still } } },
    }));
    answer(at, "batch", "add", fileOf("b.json", batch(at.world, "models-1", rows, [stage("game", { gate: "owner" })])));
    answer(at, "batch", "run", "models-1");
    answer(at, "review", "redo", REDONE, "r1", "game", "--comment", "a rounder shade");
    answer(at, "batch", "run", "models-1");
    const { models: versions } = answer<{ models: { round: string; file: string }[] }>(at, "run", "show", REDONE);
    assert.equal(versions.length, 2, "an agent sees both versions");
    assert.ok(versions.every(({ file }) => existsSync(file)));
    dashboard = await startDashboard(["--config", at.config]);
    assets = `${dashboard.base}/p/demo/assets`;
    review = `${dashboard.base}/p/demo/review`;
    browser = await Browser.launch(chromium as string, { webgl: true });
    await browser.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
  });

  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  test("the surface shows with its texture, without it, or in its flat colours", async () => {
    await browser.viewport(DESKTOP);
    await inspect(RIGGED);
    assert.deepEqual(await browser.evaluate(LABELS), ["Texture", "Colours", "No texture"]);
    const textured = await seen();
    assert.ok(textured.green > 500 && textured.red > 500, JSON.stringify(textured));
    await click("No texture");
    const plain = await seen();
    assert.ok(plain.green === 0 && plain.red === 0 && plain.grey > 1000, JSON.stringify(plain));
    await click("Colours");
    const colours = await seen();
    assert.ok(colours.green === 0 && colours.red > 500, JSON.stringify(colours));
  });

  test("a model without a texture says so and offers no switch for it", async () => {
    await inspect(PLAIN);
    assert.deepEqual(await browser.evaluate(LABELS), []);
    assert.match(await browser.evaluate("document.querySelector('.mv-surface').textContent"), /has no texture/);
  });

  test("the triangles lie over the surface, or show alone", async () => {
    await inspect(PLAIN);
    const surface = await seen();
    await click("Triangles over the surface");
    const over = await seen();
    assert.notDeepEqual(over, surface, "the lines are drawn");
    await click("Triangles only");
    const alone = await seen();
    assert.ok(alone.any > 50 && alone.any < surface.any / 3, `${alone.any} of ${surface.any}`);
    await click("No triangles");
    assert.ok(Math.abs((await seen()).any - surface.any) < surface.any / 50, "the surface is back");
  });

  test("each part has its triangle count and can be hidden alone", async () => {
    await inspect(RIGGED);
    await click("Texture");
    await click("Parts and more");
    const parts = `[...document.querySelectorAll('.mv-part')].map((p) => p.textContent.replace(/\\s+/g, ' ').trim())`;
    assert.deepEqual(await browser.evaluate(parts), [`${BODY} 12`, `${LAMP} 12`]);
    await browser.evaluate(`document.querySelector('.mv-part input[value="1"]').click()`);
    const { green, red } = await seen();
    assert.ok(green > 500 && red === 0, `green ${green}, red ${red}`);
    await browser.evaluate(`document.querySelector('.mv-part input[value="1"]').click()`);
    assert.ok((await seen()).red > 500);
  });

  test("the skeleton and the clip are offered only where the file has them", async () => {
    await inspect(RIGGED);
    await click("Parts and more");
    const before = await seen();
    await click("Skeleton");
    assert.notDeepEqual(await seen(), before, "the bones are drawn");
    await click("Skeleton");
    assert.equal(await browser.evaluate(`${VIEW}.dataset.drawing`), "false", "nothing is drawn while nothing moves");
    await click(`Play ${CLIP}`);
    await browser.until(`${VIEW}.dataset.drawing === "true"`, "the clip to play");
    await click(`Pause ${CLIP}`);
    await browser.until(`${VIEW}.dataset.drawing === "false"`, "the clip to stop");
    await inspect(PLAIN);
    await click("Parts and more");
    assert.equal(await browser.evaluate(`Boolean(${press("Skeleton")} || document.querySelector('.mv-clip'))`), false);
  });

  test("one line gives the facts of the model", async () => {
    await inspect(RIGGED);
    assert.equal(
      await browser.evaluate(FACTS),
      "24 triangles · 2 meshes · 2 materials · texture 64 × 32 · 2 bones · 1 clip",
    );
    await inspect(PLAIN);
    assert.equal(await browser.evaluate(FACTS), "12 triangles · 1 mesh · 1 material · no texture");
  });

  test("one press gives a view, and the buttons and keys zoom, move and reset", async () => {
    await inspect(PLAIN);
    const start = await browser.evaluate<number>(AZIMUTH);
    for (const [label, degrees] of [
      ["Front", 0],
      ["Side", 90],
      ["Back", 180],
    ] as const) {
      await click(label);
      assert.equal(await browser.evaluate(AZIMUTH), degrees, label);
    }
    const far = await browser.evaluate<number>(DISTANCE);
    await click("Zoom in");
    assert.ok((await browser.evaluate<number>(DISTANCE)) < far);
    await click("Zoom out");
    await browser.evaluate(`${VIEW}.focus()`);
    await browser.key("+");
    assert.ok((await browser.evaluate<number>(DISTANCE)) < far, "+ zooms");
    const moved = `${VIEW}.dataset.moved`;
    assert.equal(await browser.evaluate(moved), "false");
    await browser.key("ArrowRight", SHIFT);
    assert.equal(await browser.evaluate(moved), "true", "Shift and an arrow move the model");
    await click("Reset the view");
    assert.deepEqual(await browser.evaluate(`[${AZIMUTH}, ${moved}]`), [start, "false"]);
  });

  test("the choice stays from one model to the next and after a reload", async () => {
    await inspect(RIGGED);
    await click("No texture");
    await click("Triangles over the surface");
    await browser.evaluate(`document.querySelector('.asset-tile[data-asset="${PLAIN}"]').click()`);
    await browser.until(`${VIEW}?.getAttribute('aria-label').startsWith('${PLAIN}') && ${LOADED}`, "the next model");
    assert.equal(await browser.evaluate(`${press("Triangles over the surface")}.getAttribute('aria-pressed')`), "true");
    await inspect(RIGGED);
    assert.equal(await browser.evaluate(`${press("No texture")}.getAttribute('aria-pressed')`), "true");
    await click("Texture");
    await click("No triangles");
  });

  test("full screen fills the window, and Escape leaves it without closing the asset", async () => {
    await inspect(PLAIN);
    await click("Full screen");
    await browser.until(FILLS, "the viewer to fill the window");
    await browser.key("Escape");
    await browser.until(`!${FILLS}`, "the viewer to go back");
    assert.ok(await browser.evaluate("Boolean(document.querySelector('.asset-panel'))"), "the asset stays open");
  });

  test("a phone has every control at 44 px, moves the model with one finger when asked, and does not scroll sideways", async () => {
    await browser.viewport(PHONE);
    await inspect(RIGGED);
    await click("Parts and more");
    const small = await browser.evaluate<string[]>(
      `[...document.querySelectorAll('.model-viewer :is(button, summary, .mv-part)')].filter((b) => { const r = b.getBoundingClientRect(); return r.width && (r.height < 44 || r.width < 44); }).map((b) => b.textContent.trim() || b.getAttribute('aria-label'))`,
    );
    assert.deepEqual(small, []);
    assert.ok(await browser.evaluate("document.documentElement.scrollWidth <= innerWidth"));
    assert.match(await browser.evaluate("document.querySelector('.mv-hint').textContent"), /pinch/i);
    await click("Move with one finger");
    const azimuth = await browser.evaluate(AZIMUTH);
    const { x, y } = await browser.evaluate<{ x: number; y: number }>(
      `(() => { ${VIEW}.scrollIntoView({ block: "center" }); const r = ${VIEW}.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
    );
    await browser.drag({ x: x - 60, y }, { x: x + 60, y: y + 20 });
    await browser.until(`${VIEW}.dataset.moved === "true"`, "the drag to move the model");
    assert.equal(await browser.evaluate(AZIMUTH), azimuth, "the drag does not turn it");
    await browser.viewport(DESKTOP);
  });

  test("Review shows the same viewer for a 3D result, and its still on demand", async () => {
    await browser.open(`${review}?type=3d&asset=${RIGGED}`, LOADED);
    assert.ok(await browser.evaluate("Boolean(document.querySelector('.rv-stage .model-viewer canvas'))"));
    await browser.evaluate(`document.querySelector('.rv-others [data-action="inbox-view"]').click()`);
    await browser.until(
      "document.querySelector('.rv-shown img') && !document.querySelector('.model-viewer')",
      "a still",
    );
    await browser.evaluate(`document.querySelector('[data-action="inbox-model"]').click()`);
    await browser.until(LOADED, "the model again");
  });

  test("the model file of a stage opens in the viewer, and the address keeps it", async () => {
    await browser.open(`${assets}?type=3d&kind=prop&asset=${RIGGED}`, "document.querySelector('.stage-model')");
    await browser.evaluate("document.querySelector('.stage-model').click()");
    await browser.until("new URL(location).searchParams.has('model')", "the address to name the file");
    await browser.until(LOADED, "the model");
    assert.ok(await browser.evaluate("Boolean(document.querySelector('.stage-model'))"), "the stage stays");
    assert.equal(await browser.evaluate("new URL(location).searchParams.get('kind')"), "prop");
  });

  test("a model of 230,000 triangles opens and switches, and closing it frees it", async () => {
    await inspect(DENSE);
    assert.match(await browser.evaluate(FACTS), /^231,200 triangles/);
    await click("Triangles over the surface");
    await click("No triangles");
    await browser.evaluate(`window.heldCanvas = ${VIEW}.querySelector('canvas')`);
    await browser.evaluate(`${VIEW}.focus()`);
    await browser.key("Escape");
    await browser.until(
      "!document.querySelector('.turntable-view') && window.heldCanvas.getContext('webgl2').isContextLost()",
      "the viewer to be freed",
    );
  });

  const openInReview = (asset: string) => browser.open(`${review}?type=3d&asset=${asset}`, LOADED);
  const askedAsset = "new URL(location).searchParams.get('asset')";
  const DECIDED = "Boolean(document.querySelector('.rv-stamp'))";

  test("in Review the keys of the viewer turn the model and never leave the item", async () => {
    await openInReview(PLAIN);
    const azimuth = await browser.evaluate(AZIMUTH);
    await browser.evaluate(`${press("Zoom in")}.focus()`);
    await browser.key("ArrowRight");
    assert.equal(await browser.evaluate(askedAsset), PLAIN);
    assert.notEqual(await browser.evaluate(AZIMUTH), azimuth);
  });

  test("in full screen no key reaches the decision behind it, and Escape works with nothing focused", async () => {
    await openInReview(PLAIN);
    await click("Full screen");
    await browser.until(FILLS, "the viewer to fill the window");
    await browser.key("a");
    await browser.evaluate("document.activeElement.blur()");
    await browser.key("a");
    assert.equal(await browser.evaluate(DECIDED), false);
    for (let tabs = 0; tabs < 30; tabs += 1) await browser.key("Tab");
    assert.ok(
      await browser.evaluate(
        "document.activeElement === document.body || Boolean(document.activeElement.closest('.model-viewer'))",
      ),
      "Tab stays in the viewer",
    );
    await browser.evaluate("document.activeElement.blur()");
    await browser.key("Escape");
    await browser.until(`!${FILLS} && ${LOADED}`, "the viewer to go back");
    assert.equal(await browser.evaluate(askedAsset), PLAIN);
  });

  test("the earlier round lies over the model, and the model is still there after", async () => {
    await openInReview(REDONE);
    await click("Side");
    await browser.evaluate(`window.keptCanvas = ${VIEW}.querySelector('canvas')`);
    const compare = `document.querySelector('[data-compare="earlier"]')`;
    await browser.evaluate(`${compare}.click()`);
    const covered = `(() => { const r = document.querySelector('.rv-turns .rv-zoom img')?.getBoundingClientRect(); return Boolean(r && r.width > 100 && r.height > 100 && document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest('.rv-zoom')); })()`;
    await browser.until(covered, "the earlier picture");
    await browser.evaluate("window.dispatchEvent(new PopStateEvent('popstate'))");
    await browser.evaluate(`${compare}.click()`);
    await browser.until("!document.querySelector('.rv-turns .rv-zoom')", "the model alone");
    assert.ok(await browser.evaluate(`window.keptCanvas === ${VIEW}.querySelector('canvas')`), "the same viewer");
    assert.equal(await browser.evaluate(AZIMUTH), 90);
  });

  test("hiding a part leaves the list where it was scrolled", async () => {
    await inspect(RIGGED);
    await click("Parts and more");
    const list = "document.querySelector('.mv-parts')";
    await browser.evaluate(
      `(() => { document.head.insertAdjacentHTML('beforeend', '<style>.mv-parts { max-height: 30px !important; }</style>'); ${list}.scrollTop = 20; })()`,
    );
    const at = await browser.evaluate<number>(`${list}.scrollTop`);
    assert.ok(at > 0);
    await browser.evaluate("document.querySelector('.mv-part input[value=\"1\"]').click()");
    assert.equal(await browser.evaluate(`${list}.scrollTop`), at);
    await browser.evaluate(
      "(() => { window.oldPanel = document.querySelector('.asset-hero'); history.replaceState(null, '', location.search + '&stage=concept'); dispatchEvent(new PopStateEvent('popstate')); })()",
    );
    await browser.until(`!window.oldPanel.isConnected && ${LOADED}`, "the page to repaint");
    assert.equal(await browser.evaluate(`${list}.scrollTop`), at, "after a repaint");
  });

  test("on a phone Review reaches the still of a model and comes back", async () => {
    await browser.viewport(PHONE);
    await openInReview(RIGGED);
    const isWhole =
      "document.querySelector('.model-viewer').getBoundingClientRect().bottom <= document.querySelector('.rv-stage').getBoundingClientRect().bottom";
    assert.ok(await browser.evaluate(isWhole), "the stage shows the whole viewer");
    const dot = "document.querySelector('.rv-dots button')";
    assert.ok(await browser.evaluate(`Boolean(${dot}?.getBoundingClientRect().width)`));
    await browser.evaluate(`${dot}.click()`);
    await browser.until("!document.querySelector('.model-viewer')", "the still");
    await browser.evaluate(`document.querySelector('[data-action="inbox-model"]').click()`);
    await browser.until(LOADED, "the model again");
    await browser.viewport(DESKTOP);
  });

  test("one press goes from one version of a model to another, seen from the same side", async () => {
    await inspect(REDONE);
    const versions = `[...document.querySelectorAll('.model-versions a')].map((a) => [a.textContent.trim(), a.getAttribute('aria-current')])`;
    const [first, second] = await browser.evaluate<[string, string | null][]>(versions);
    assert.deepEqual([first?.[1], second?.[1]], [null, "true"], "the newest version shows first");
    await click("Side");
    await click("Zoom in");
    const seenFrom = `[${AZIMUTH}, ${DISTANCE}.toFixed(3)]`;
    const before = await browser.evaluate(seenFrom);
    await browser.evaluate(`window.firstView = ${VIEW}; document.querySelector('.model-versions a').click()`);
    await browser.until(`window.firstView !== ${VIEW} && ${LOADED}`, "the other version");
    assert.deepEqual(await browser.evaluate(seenFrom), before);
    assert.deepEqual(
      (await browser.evaluate<[string, string | null][]>(versions)).map(([, on]) => on),
      ["true", null],
    );
    await inspect(PLAIN);
    assert.equal(await browser.evaluate("Boolean(document.querySelector('.model-versions'))"), false);
  });

  const pressVersion = (index: number) => `document.querySelectorAll('.model-versions a')[${index}].click()`;
  const motion = (value: "reduce" | "no-preference") =>
    browser.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value }] });

  test("a turning model keeps turning from the same side in its other version", async () => {
    await motion("no-preference");
    try {
      await inspect(REDONE);
      const start = await browser.evaluate<number>(AZIMUTH);
      await setTimeout(TURN_FOR_MS);
      await browser.evaluate(`window.firstView = ${VIEW}; ${pressVersion(0)}`);
      await browser.until(`window.firstView !== ${VIEW} && ${LOADED}`, "the other version");
      const opened = await browser.evaluate<number>(AZIMUTH);
      assert.ok(Math.abs(opened - start) > 10, `opened at ${opened}, not back at ${start}`);
      await browser.until(`${VIEW}.dataset.turning === "true"`, "the model to go on turning");
    } finally {
      await motion("reduce");
    }
  });

  test("a second press before the version has loaded keeps the side", async () => {
    await inspect(REDONE);
    await click("Side");
    await browser.evaluate(`window.firstView = ${VIEW}; ${pressVersion(0)}; ${pressVersion(1)}`);
    await browser.until(`window.firstView !== ${VIEW} && ${LOADED}`, "the newest version again");
    assert.equal(await browser.evaluate(AZIMUTH), 90);
  });

  test("going back to an asset opens the version of the address, and loads no other", async () => {
    await inspect(REDONE);
    await browser.evaluate(`window.firstView = ${VIEW}; ${pressVersion(0)}`);
    await browser.until(`window.firstView !== ${VIEW} && ${LOADED}`, "the older version");
    const asked = await browser.evaluate("new URL(location).searchParams.get('model')");
    await browser.evaluate(`document.querySelector('.asset-tile[data-asset="${PLAIN}"]').click()`);
    await browser.until(`${VIEW}?.getAttribute('aria-label').startsWith('${PLAIN}') && ${LOADED}`, "another asset");
    await browser.evaluate(
      "(() => { window.docked = new Set(); new MutationObserver(() => { const slot = document.querySelector('[data-turntable][data-model]'); if (slot) window.docked.add(decodeURIComponent(slot.dataset.model)); }).observe(document.body, { childList: true, subtree: true }); history.back(); })()",
    );
    await browser.until(`${VIEW}?.getAttribute('aria-label').startsWith('${REDONE}') && ${LOADED}`, "the asset again");
    const opened = await browser.evaluate<string[]>("[...window.docked]");
    assert.deepEqual(
      opened.filter((url) => url.includes(REDONE)).map((url) => url.endsWith(String(asked))),
      [true],
    );
  });

  test("on a phone each version is 44 px and clear of the button that closes the asset", async () => {
    await browser.viewport(PHONE);
    await inspect(REDONE);
    const boxes = await browser.evaluate<{ width: number; height: number; right: number; bottom: number }[]>(
      "[...document.querySelectorAll('.model-versions a')].map((a) => a.getBoundingClientRect().toJSON())",
    );
    assert.ok(boxes.length > 1 && boxes.every(({ width, height }) => width >= 44 && height >= 44));
    const { left, bottom } = await browser.evaluate<{ left: number; bottom: number }>(
      "document.querySelector('.asset-panel .crumb a').getBoundingClientRect().toJSON()",
    );
    assert.ok(boxes.every(({ right }) => right <= left));
    const stage = await browser.evaluate<number>("document.querySelector('.mv-stage').getBoundingClientRect().top");
    assert.ok(bottom <= stage, `Close ends at ${bottom}, the stage starts at ${stage}`);
    await browser.viewport(DESKTOP);
  });
});
