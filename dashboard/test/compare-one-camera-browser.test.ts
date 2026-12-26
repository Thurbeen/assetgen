import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { batch, stage, type World } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";
import { addTallAsset, storeOfVersions, TALL, TEXTURED, WITHOUT_ITS_MODEL } from "./version-store.ts";

const chromium = findChromium();
const viewportOf = (name: string) => VIEWPORTS.find((v) => v.name === name) as Viewport;
const LAPTOP = viewportOf("laptop");
const PHONE = viewportOf("phone-390");

const VIEWS = "[...document.querySelectorAll('.asset-compare .turntable-view')]";
const BOTH_LOADED = `${VIEWS}.length === 2 && ${VIEWS}.every((e) => e.dataset.loaded === 'true')`;
const MODELS =
  "[...document.querySelectorAll('.asset-compare [data-model]')].map((e) => decodeURIComponent(e.dataset.model).split('/').slice(-3).join('/'))";
const CAMERAS = `${VIEWS}.map((e) => ({ azimuth: Number(e.dataset.azimuth), share: Number(e.dataset.distance) / Number(e.dataset.framing) }))`;
const HEADS =
  "[...document.querySelectorAll('.compare-result h3')].map((e) => e.textContent.replace(/\\s+/g, ' ').trim())";
const PICKED = `[...document.querySelectorAll('.asset-compare .version-entry a[aria-current="true"] b')].map((e) => e.textContent)`;
const pairIs = (pair: string) => `new URL(location).searchParams.get('compare') === '${pair}'`;
const entry = (version: number) =>
  `document.querySelector('.asset-compare .version-entry[data-version="${version}"] a')`;

type Camera = { azimuth: number; share: number };

describe("Assets: two versions beside each other with one camera", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let dashboard: { server: ChildProcess; base: string };
  let assets: string;
  let world: World;

  const motion = (value: "reduce" | "no-preference") =>
    browser.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value }] });
  const compare = async (viewport: Viewport, pair: string, ready = BOTH_LOADED, type = "3d") => {
    await browser.viewport(viewport);
    await browser.open(`${assets}?type=${type}&asset=lantern&compare=${pair}`, ready);
  };
  const cameras = () => browser.evaluate<[Camera, Camera]>(CAMERAS);
  const dragIn = async (side: 0 | 1, across: number) => {
    const at = await browser.evaluate<{ x: number; y: number }>(
      `(() => { const r = ${VIEWS}[${side}].getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
    );
    const mouse = (type: string, x: number, buttons: number) =>
      browser.send("Input.dispatchMouseEvent", { type, x, y: at.y, button: "left", buttons, clickCount: 1 });
    await mouse("mousePressed", at.x, 1);
    for (let step = 1; step <= 5; step += 1) await mouse("mouseMoved", at.x + (across * step) / 5, 1);
    await mouse("mouseReleased", at.x + across, 0);
  };

  before(async () => {
    const made = await storeOfVersions();
    const { config } = made;
    world = made.world;
    await addTallAsset(world);
    dashboard = await startDashboard(["--config", config], { env: world.env });
    assets = `${dashboard.base}/p/demo/assets`;
    browser = await Browser.launch(chromium as string, { webgl: true });
    await motion("reduce");
  });

  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  for (const viewport of [LAPTOP, PHONE])
    test(`a drag in one view turns both, from either side, at ${viewport.name}`, async () => {
      await compare(viewport, "3-5");
      assert.deepEqual(await browser.evaluate(MODELS), ["shape/r2-1/model.glb", "game/final-5/game.glb"]);
      const start = await cameras();
      assert.equal(start[0].azimuth, start[1].azimuth);
      for (const side of [0, 1] as const) {
        const [before] = await cameras();
        await dragIn(side, 60);
        const [left, right] = await cameras();
        assert.notEqual(left.azimuth, before.azimuth, `a drag in view ${side} turns the left one`);
        assert.equal(left.azimuth, right.azimuth);
      }
      const boxes = await browser.evaluate<{ left: number; right: number; top: number; height: number }[]>(
        `${VIEWS}.map((e) => e.getBoundingClientRect().toJSON())`,
      );
      assert.equal(boxes[0]?.top, boxes[1]?.top);
      assert.ok((boxes[0]?.right ?? 0) <= (boxes[1]?.left ?? 0) && boxes.every(({ height }) => height > 150));
      assert.equal(await browser.evaluate("document.documentElement.scrollWidth > innerWidth"), false);
      assert.match(await browser.evaluate("document.querySelector('.asset-compare').textContent"), /One camera: /);
    });

  test("zoom, the keys and a look change both views", async () => {
    await compare(LAPTOP, "3-5");
    await browser.evaluate(`${VIEWS}[1].focus()`);
    await browser.key("+");
    await browser.key("ArrowRight");
    const [left, right] = await cameras();
    assert.ok(left.share < 0.9, `the left view came nearer: ${left.share}`);
    assert.ok(Math.abs(left.share - right.share) < 0.01, `${left.share} and ${right.share}`);
    assert.equal(left.azimuth, right.azimuth);
    const lines = `[...document.querySelectorAll('.asset-compare .mv-looks')].map((e) => [...e.querySelectorAll('[aria-pressed="true"]')].some((b) => b.textContent.trim() === 'Triangle lines'))`;
    assert.deepEqual(await browser.evaluate(lines), [false, false]);
    await browser.key("5");
    assert.deepEqual(await browser.evaluate(lines), [true, true]);
  });

  test("the two models turn by themselves together until one is held", async () => {
    await motion("no-preference");
    try {
      await compare(LAPTOP, "3-5");
      const turning = `${VIEWS}.map((e) => e.dataset.turning)`;
      assert.deepEqual(await browser.evaluate(turning), ["true", "false"], "one view turns, the other follows");
      const [, start] = await cameras();
      await browser.until(`${CAMERAS}[1].azimuth !== ${start.azimuth}`, "the other view to follow");
      await dragIn(1, 40);
      assert.deepEqual(await browser.evaluate(turning), ["false", "false"]);
      const held = await cameras();
      assert.equal(held[0].azimuth, held[1].azimuth);
      await new Promise((done) => setTimeout(done, 400));
      assert.deepEqual(await cameras(), held);
    } finally {
      await motion("reduce");
    }
  });

  test("picks made while a pair still loads all count", async () => {
    await compare(LAPTOP, "3-5");
    await browser.evaluate(`(() => {
      const real = window.fetch;
      window.fetch = async (url, init) => {
        if (String(url).includes('/api/asset-compare')) await new Promise((done) => setTimeout(done, 400));
        return real(url, init);
      };
    })()`);
    await browser.key("n");
    await browser.key("p");
    await browser.key("p");
    await browser.until(pairIs("2-5"), "the pair two older");
    await browser.evaluate(
      `${entry(1)}.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true }))`,
    );
    await browser.until(pairIs("2-1"), "the left pick to stay");
    assert.deepEqual(await browser.evaluate(PICKED), ["Version 1", "Version 2"]);
  });

  test("compare opens with the camera of the asset page", async () => {
    await browser.viewport(LAPTOP);
    const one = "document.querySelector('.turntable-slot .turntable-view')";
    await browser.open(`${assets}?type=3d&asset=lantern&version=3`, `${one}?.dataset.loaded === 'true'`);
    await browser.evaluate(`${one}.focus()`);
    for (let turn = 0; turn < 3; turn += 1) await browser.key("ArrowRight");
    const turned = await browser.evaluate<string>(`${one}.dataset.azimuth`);
    await browser.evaluate("document.querySelector('.version-compare').click()");
    await browser.until(BOTH_LOADED, "both views");
    assert.deepEqual(
      (await cameras()).map(({ azimuth }) => azimuth),
      [Number(turned), Number(turned)],
    );
  });

  test("the focus stays in compare when the view that had it goes away", async () => {
    await compare(LAPTOP, "3-5");
    await browser.evaluate(`${VIEWS}[1].focus()`);
    await browser.key("n");
    await browser.until(`${pairIs("4-5")} && !${VIEWS}.length`, "two stills");
    assert.equal(await browser.evaluate("Boolean(document.activeElement.closest('.asset-compare'))"), true);
  });

  test("the keys pass over a version that has not run", async () => {
    const queued = batch(world, "props-later", ["lantern"], [stage("picture")], { title: "Later" });
    const file = join(world.store, "_pipeline", "queue", `${queued.name}.json`);
    const added_at = "2026-12-20T10:00:00.000Z";
    writeFileSync(file, JSON.stringify({ version: 2, state: "queued", added_at, batch: queued }));
    try {
      await compare(LAPTOP, "2-5", `${entry(6)}?.getAttribute('aria-disabled') === 'true'`);
      await browser.key("End");
      await browser.until(pairIs("4-5"), "the newest version that can be on the left");
    } finally {
      rmSync(file);
    }
  });

  test("the row picks the two versions, P and N move the left one, and Swap changes the sides", async () => {
    await compare(LAPTOP, "3-5");
    assert.deepEqual(await browser.evaluate(PICKED), ["Version 3", "Version 5"]);
    await dragIn(0, 60);
    const [turned] = await cameras();
    await browser.evaluate("document.querySelector('.swap-versions').click()");
    await browser.until(
      `${pairIs("5-3")} && ${HEADS}[0].startsWith('Version 5') && ${BOTH_LOADED}`,
      "the sides to change",
    );
    assert.deepEqual(await browser.evaluate(MODELS), ["game/final-5/game.glb", "shape/r2-1/model.glb"]);
    assert.deepEqual(
      (await cameras()).map(({ azimuth }) => azimuth),
      [turned.azimuth, turned.azimuth],
    );
    await browser.evaluate(`${entry(2)}.click()`);
    await browser.until(`${pairIs("2-3")} && ${HEADS}[0].startsWith('Version 2')`, "Version 2 on the left");
    await browser.evaluate(
      `${entry(5)}.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true }))`,
    );
    await browser.until(`${pairIs("2-5")} && ${HEADS}[1].startsWith('Version 5')`, "Version 5 on the right");
    await browser.key("n");
    await browser.until(`${pairIs("3-5")} && ${HEADS}[0].startsWith('Version 3')`, "a newer left version");
    await browser.key("n");
    await browser.until(`${pairIs("4-5")} && ${HEADS}[0].startsWith('Version 4')`, "Version 4 on the left");
    await browser.key("n");
    assert.equal(await browser.evaluate(pairIs("4-5")), true, "it never takes the version of the right");
    await browser.key("p");
    await browser.until(`${pairIs("3-5")} && ${BOTH_LOADED}`, "back to the models");
  });

  for (const viewport of [LAPTOP, PHONE])
    test(`two tall pictures stay in their place, and no texture stands for a version, at ${viewport.name}`, async () => {
      const pictures = "[...document.querySelectorAll('.compare-picture img')]";
      await browser.viewport(viewport);
      await browser.open(
        `${assets}?type=3d&asset=${TALL}&compare=2-${TEXTURED}`,
        `${pictures}.length === 2 && ${pictures}.every((e) => e.complete && e.naturalHeight > 0)`,
      );
      const places = await browser.evaluate<{ picture: number; place: number; below: number }[]>(
        `${pictures}.map((e) => {
          const place = e.closest('.compare-picture');
          return {
            picture: e.getBoundingClientRect().bottom,
            place: place.getBoundingClientRect().bottom,
            below: place.nextElementSibling.getBoundingClientRect().top,
          };
        })`,
      );
      for (const { picture, place, below } of places) {
        assert.ok(picture <= place + 1, `the picture ends at ${picture}, its place at ${place}`);
        assert.ok(place <= below, `its place ends at ${place}, the text starts at ${below}`);
      }
      const shown = await browser.evaluate<string[]>(`${pictures}.map((e) => decodeURIComponent(e.src))`);
      assert.deepEqual(
        shown.map((src) => /picture\/r2\/front\.png/.test(src)),
        [true, true],
        shown.join(" "),
      );
    });

  test("no texture stands for a version whose model is not on this computer", async () => {
    const sources = "[...document.querySelectorAll('.compare-picture img')].map((e) => decodeURIComponent(e.src))";
    for (const type of ["2d", "3d"]) {
      await browser.open(
        `${assets}?type=${type}&asset=${TALL}&compare=1-${WITHOUT_ITS_MODEL}`,
        `${sources}.length === 2`,
      );
      assert.match((await browser.evaluate<string[]>(sources))[1] ?? "", /picture\/r2\/front\.png/, type);
    }
  });

  test("a picture and a model, and two pictures, compare as stills and load no model", async () => {
    const STILLS = "document.querySelectorAll('.compare-picture img').length === 2";
    const FILES =
      "[...document.querySelectorAll('.compare-picture img')].map((e) => decodeURIComponent(new URL(e.src).pathname).split('/').slice(-3).join('/'))";
    for (const [pair, type, files] of [
      ["1-2", "3d", ["picture/r1/front.png", "picture/r2/front.png"]],
      ["2-3", "3d", ["picture/r2/front.png", "shape/r2-2/still.png"]],
      ["3-5", "2d", ["shape/r2-2/still.png", "game/final-5/still.png"]],
    ] as const) {
      await compare(LAPTOP, pair, STILLS, type);
      assert.deepEqual(await browser.evaluate(FILES), files, pair);
      assert.equal(await browser.evaluate(`${VIEWS}.length`), 0, pair);
      const asked = "performance.getEntriesByType('resource').filter(({ name }) => name.includes('.glb')).length";
      assert.equal(await browser.evaluate(asked), 0, pair);
    }
  });

  test("leaving the comparison leaves one viewer, from the same side, with its tools and keys", async () => {
    await compare(LAPTOP, "3-5");
    await dragIn(0, 60);
    const [turned] = await cameras();
    await browser.key("Escape");
    const alone =
      "document.querySelectorAll('.turntable-view').length === 1 && document.querySelector('.asset-hero .turntable-view')?.dataset.loaded === 'true'";
    await browser.until(alone, "one viewer");
    const azimuth = "Number(document.querySelector('.turntable-view').dataset.azimuth)";
    assert.equal(await browser.evaluate(azimuth), turned.azimuth);
    assert.equal(
      await browser.evaluate("document.querySelector('.mv-tools').getBoundingClientRect().height > 0"),
      true,
    );
    await browser.evaluate("document.querySelector('.turntable-view').focus()");
    await browser.key("ArrowRight");
    assert.notEqual(await browser.evaluate(azimuth), turned.azimuth);
  });
});
