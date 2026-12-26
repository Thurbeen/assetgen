import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { after, before, describe, test } from "node:test";
import { addBatch, batch, cli, makeWorld, stage } from "../../core/test/runner/support.ts";
import { gatesWaiting } from "../src/pictures.ts";
import { status } from "../src/status.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";
import { configFileOf, configOf } from "./replaced-store.ts";

const chromium = findChromium();
const viewportOf = (width: number) => VIEWPORTS.find((v) => v.width === width) as Viewport;
const WIDE = viewportOf(1280);
const PHONE = viewportOf(390);
const DRAFTS = ["anvil", "bellows", "candle"];
const FINALS = ["oil-lamp", "lantern"];
const SHAPES = ["barrel", "crate", "ladder", "bucket"];
const GAMES = ["wagon", "well", "kettle", "stool", "table"];
const PICTURES = DRAFTS.length + FINALS.length;
const MODELS = SHAPES.length + GAMES.length;
const EVERYTHING = PICTURES + MODELS;
const VIEWER = "document.querySelector('.rv-count')";

describe("Review is one run of everything that waits, pictures first and then 3D", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let world: ReturnType<typeof makeWorld>;
  let dashboard: { server: ChildProcess; base: string };
  const page = (path: string) => `${dashboard.base}/p/demo${path}`;
  const texts = (selector: string) =>
    browser.evaluate<string[]>(
      `[...document.querySelectorAll(${JSON.stringify(selector)})].map((e) => e.textContent.replace(/\\s+/g, " ").trim())`,
    );
  const text = async (selector: string) => (await texts(selector))[0] ?? "";
  const numberIn = (said: string, at: RegExp) => Number(said.match(at)?.[1] ?? Number.NaN);
  const counted = async () => ({
    chip: numberIn(await text('.rv-types [aria-pressed="true"]'), /(\d+)$/),
    viewer: numberIn(await text(".rv-count"), /of (\d+)/),
    toDecide: numberIn(await text('[data-show="waiting"]'), /(\d+)$/),
    line: numberIn(await text(".rv-counts"), /(\d+) waiting/),
    film: (await texts(".inbox-item")).length,
  });
  const all = (n: number) => ({ chip: n, viewer: n, toDecide: n, line: n, film: n });
  const shownKey = () =>
    browser.evaluate<string>(`document.querySelector('.inbox-item[aria-pressed="true"]')?.dataset.key ?? ""`);
  const walk = async (count: number) => {
    const seen = [await shownKey()];
    while (seen.length < count) {
      await browser.key("ArrowRight");
      await browser.until(`${VIEWER}?.textContent.startsWith("${seen.length + 1} of ")`, `item ${seen.length + 1}`);
      seen.push(await shownKey());
    }
    return seen.map((key) => key.split("|")[0] as string);
  };
  const choose = async (type: string, count: number) => {
    await browser.evaluate(`document.querySelector('.rv-types [data-value="${type}"]').click()`);
    await browser.until(`${VIEWER}?.textContent.includes("of ${count}")`, `the ${count} of ${type || "all"}`);
  };

  before(async () => {
    world = makeWorld();
    const add = (name: string, assets: string[], step: string, label: string, file: string) =>
      assert.equal(
        addBatch(world, batch(world, name, assets, [stage(step, { label, gate: "owner", params: { files: [file] } })]))
          .code,
        0,
      );
    add("games-1", GAMES, "game", "Game", "game.glb");
    add("drafts-1", DRAFTS, "concept", "Drafts", "concept.png");
    add("shapes-1", SHAPES, "shape", "Shape", "try-1.glb");
    add("finals-1", FINALS, "final", "Final", "final.png");
    assert.equal(cli(world, "run").code, 0);
    dashboard = await startDashboard(["--config", configFileOf(world)]);
    browser = await Browser.launch(chromium as string);
    await browser.viewport(WIDE);
    await browser.open(page("/manifest.webmanifest"), "true");
    await browser.evaluate("localStorage.setItem('review-mode:demo', 'one')");
  });
  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  test("it opens on everything and walks from the last picture to the first 3D result", async () => {
    await browser.open(page("/review"), VIEWER);
    assert.deepEqual(await texts(".rv-types button"), [`All ${EVERYTHING}`, `2D ${PICTURES}`, `3D ${MODELS}`]);
    assert.deepEqual(await counted(), all(EVERYTHING));
    assert.deepEqual(await texts("[data-gate-tab]"), [], "no list per step beside All");
    const seen = await walk(EVERYTHING);
    assert.deepEqual(seen.slice(0, PICTURES).toSorted(), [...DRAFTS, ...FINALS].toSorted());
    assert.deepEqual(seen.slice(PICTURES).toSorted(), [...SHAPES, ...GAMES].toSorted());
  });

  test("the chip, the viewer, To decide and the list say one number for each filter", async () => {
    await browser.open(page("/review"), VIEWER);
    for (const [type, count] of [
      ["2d", PICTURES],
      ["3d", MODELS],
      ["", EVERYTHING],
    ] as const) {
      await choose(type, count);
      assert.deepEqual(await counted(), all(count), type || "all");
    }
  });

  test("the page, status and gate list count the same", async () => {
    const config = configOf(world);
    const found = status(config);
    await browser.open(page("/review"), VIEWER);
    const gates = gatesWaiting(config, found).flatMap(({ waiting }) => waiting);
    assert.deepEqual([(await counted()).toDecide, found.waiting.length, gates.length], Array(3).fill(EVERYTHING));
  });

  test("inside a group its steps are a filter, and an old address of a step sets it", async () => {
    await browser.open(page("/review?list=Shape"), VIEWER);
    assert.equal(await text('.rv-types [aria-pressed="true"]'), `3D ${MODELS}`);
    assert.equal(await text('[data-gate-tab][aria-pressed="true"]'), `Shape ${SHAPES.length}`);
    assert.equal((await counted()).viewer, SHAPES.length);
    assert.equal((await counted()).toDecide, SHAPES.length);
    assert.deepEqual((await texts("[data-gate-tab]")).toSorted(), [`Game ${GAMES.length}`, `Shape ${SHAPES.length}`]);
    await browser.evaluate(`document.querySelector('[data-gate-tab][aria-pressed="true"]').click()`);
    await browser.until(`${VIEWER}?.textContent.includes("of ${MODELS}")`, "the whole group again");
    assert.deepEqual(await counted(), all(MODELS));
  });

  test("the group stays when the list changes to Decided and back", async () => {
    await browser.open(page("/review?type=3d"), VIEWER);
    await browser.evaluate(`document.querySelector('[data-show="decided"]').click()`);
    await browser.until("document.querySelector('.rv-nothing')", "nothing decided");
    assert.equal(await text(".rv-nothing"), "No image of 3D is decided yet.");
    await browser.evaluate(`document.querySelector('[data-show="waiting"]').click()`);
    await browser.until(VIEWER, "what waits");
    assert.deepEqual(await counted(), all(MODELS));
  });

  for (const viewport of [WIDE, PHONE])
    test(`at ${viewport.width} wide the chips fit, cover nothing and leave one coral control`, async () => {
      await browser.viewport(viewport);
      await browser.open(page("/review"), VIEWER);
      const look = await browser.evaluate<{ sideways: number; apart: boolean; seen: boolean; main: number }>(`(() => {
        const chips = document.querySelector('.rv-types').getBoundingClientRect();
        return {
          sideways: document.documentElement.scrollWidth - innerWidth,
          apart: chips.bottom <= document.querySelector('.rv-stage').getBoundingClientRect().top,
          seen: chips.height > 0 && chips.right <= innerWidth,
          main: [...document.querySelectorAll('main .btn.approve')].filter((e) => e.getBoundingClientRect().height > 0).length,
        };
      })()`);
      assert.deepEqual(look, { sideways: 0, apart: true, seen: true, main: 1 });
      await browser.viewport(WIDE);
    });

  test("a person decides to the end without choosing a step, and the numbers agree at each decision", async () => {
    await browser.open(page("/review"), VIEWER);
    const decided: string[] = [];
    for (let left = EVERYTHING; left > 0; left--) {
      await browser.until(
        `${VIEWER}?.textContent.includes("of ${left}") && document.querySelector('.inbox-detail [data-action=step-approve]') && !document.querySelector('.rv-stamp')`,
        `${left} left`,
      );
      const { viewer, toDecide, line, film } = await counted();
      assert.deepEqual([viewer, toDecide, line, film], Array(4).fill(left));
      decided.push((await shownKey()).split("|")[0] as string);
      await browser.key("a");
    }
    await browser.until("document.querySelector('.empty-state')", "all caught up");
    assert.deepEqual(decided.slice(0, PICTURES).toSorted(), [...DRAFTS, ...FINALS].toSorted());
    assert.equal(new Set(decided).size, EVERYTHING);
  });
});
