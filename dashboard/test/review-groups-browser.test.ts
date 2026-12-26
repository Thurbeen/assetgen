import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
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
import { gatesWaiting } from "../src/pictures.ts";
import { status } from "../src/status.ts";
import { Browser, findChromium, markedPng, VIEWPORTS, type Viewport } from "./browser.ts";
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

  test("every address of an item opens it, also beside a filter that does not hold it", async () => {
    for (const address of [
      "asset=well",
      "asset=well&batch=games-1",
      "asset=well&batch=games-1&stage=game",
      "list=Game&asset=well",
      "list=Drafts&asset=well",
      "type=2d&asset=well&batch=games-1",
    ]) {
      await browser.open(page(`/review?${address}`), VIEWER);
      assert.deepEqual(await texts(".inbox-detail h2"), ["well"], address);
      const { viewer, toDecide, line, film } = await counted();
      assert.deepEqual([toDecide, line, film], [viewer, viewer, viewer], address);
    }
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

describe("a step of Review that makes pictures and models is in both groups", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  const LIVE_UPDATE_MS = 15_000;
  const NOTE = "document.querySelector('.inbox-detail textarea')";
  let browser: Browser;
  let world: ReturnType<typeof makeWorld>;
  let dashboard: { server: ChildProcess; base: string };
  let add: (name: string, assets: string[], step: string, label: string, isModel?: boolean) => void;
  const page = (path: string) => `${dashboard.base}/p/demo${path}`;
  const texts = (selector: string) =>
    browser.evaluate<string[]>(
      `[...document.querySelectorAll(${JSON.stringify(selector)})].map((e) => e.textContent.replace(/\\s+/g, " ").trim())`,
    );
  const pressed = () => texts('.rv-types [aria-pressed="true"], [data-gate-tab][aria-pressed="true"]');

  before(async () => {
    world = makeWorld();
    const picture = join(tempDir("review-groups-pictures"), "picture.png");
    writeFileSync(picture, markedPng(64, 64));
    add = (name, assets, step, label, isModel = false) => {
      const params = isModel ? { files: ["game.glb"] } : { files: [], copies: { [`${step}.png`]: picture } };
      const spec = batch(world, name, assets, [stage(step, { label, gate: "owner", params })]);
      assert.equal(addBatch(world, spec).code, 0);
      assert.equal(cli(world, "run").code, 0);
    };
    add("drafts-1", ["anvil", "bellows"], "concept", "Drafts");
    add("final-pictures-1", ["lantern"], "final", "Final");
    add("final-models-1", ["wagon", "well", "kettle"], "final", "Final", true);
    const outputs = readManifestJson(world, "kettle").rounds.r1?.stages.final?.outputs ?? {};
    review(world, [{ asset: "kettle", stage: "final", decision: "approved", outputs }]);
    dashboard = await startDashboard(["--config", configFileOf(world)]);
    browser = await Browser.launch(chromium as string);
    await browser.viewport(WIDE);
  });
  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  test("its address lands on one group, with its filter shown and one number", async () => {
    await browser.open(page("/review?list=Final"), "document.querySelector('[data-gate-tab]')");
    assert.deepEqual(await pressed(), ["Final 1", "2D 3"]);
    assert.deepEqual(await texts('[data-show="waiting"]'), ["To decide 1"]);
    await browser.open(page("/review?type=3d&list=Final"), VIEWER);
    assert.deepEqual(await pressed(), ["Final 2", "3D 2"]);
    assert.deepEqual(await texts(".rv-count"), ["1 of 2"]);
  });

  test("Decided keeps to the chosen group", async () => {
    await browser.open(page("/review?type=3d&show=decided"), "document.querySelector('.rv-row')");
    assert.deepEqual(await texts(".rv-row h2"), ["kettle"]);
    await browser.open(page("/review?type=2d&show=decided"), "document.querySelector('.rv-nothing')");
    assert.deepEqual(await texts(".rv-row h2"), []);
  });

  test("a step whose last picture is decided gives way to the rest of the pictures", async () => {
    await browser.open(page("/review?type=2d&list=Final&asset=lantern"), "document.querySelector('.inbox-detail h2')");
    await browser.key("a");
    await browser.until("document.querySelector('[data-held]')", "the hold");
    assert.deepEqual(await pressed(), ["2D 2"]);
    assert.equal(await browser.evaluate("location.search.includes('list=')"), false);
    await browser.key("z");
    await browser.until("!document.querySelector('[data-held]')", "the undo");
    assert.deepEqual(await pressed(), ["Final 1", "2D 3"]);
  });

  test("a step with nothing waiting leaves the address, and its next result does not take over the page", async () => {
    add("posters-1", ["mug"], "poster", "Posters");
    const outputs = readManifestJson(world, "mug").rounds.r1?.stages.poster?.outputs ?? {};
    review(world, [{ asset: "mug", stage: "poster", decision: "approved", outputs }]);
    await browser.open(page("/manifest.webmanifest"), "true");
    await browser.evaluate("localStorage.setItem('review-mode:demo', 'one')");
    await browser.open(page("/review?list=Posters"), NOTE);
    assert.equal(await browser.evaluate("location.search"), "");
    const [shown] = await texts(".inbox-detail h2");
    await browser.evaluate(`${NOTE}.focus()`);
    await browser.type("darker");
    add("posters-2", ["zither"], "poster", "Posters");
    await browser.until(`document.querySelector('.inbox-item[data-asset="zither"]')`, "the poster", LIVE_UPDATE_MS);
    assert.deepEqual(await texts(".inbox-detail h2"), [shown]);
    assert.equal(await browser.evaluate(`${NOTE}.value`), "darker");
    await browser.evaluate("localStorage.clear()");
  });

  test("a selection in the grid is approved over all steps of the group", async () => {
    await browser.open(page("/review?type=2d"), "document.querySelector('.rv-tile')");
    const tiles = (await texts(".rv-tile")).length;
    assert.equal(tiles, 4);
    await browser.evaluate(`document.querySelector('[data-action="grid-all"]').click()`);
    assert.deepEqual(await texts(".rv-picked"), [`${tiles} selected`]);
    await browser.key("a");
    await browser.until("document.querySelector('[data-held]')", "the hold");
    assert.match((await texts("[data-held]"))[0] ?? "", new RegExp(`Approved ${tiles} images`));
    await browser.key("z");
  });

  describe("with a step that has only models, a left-out model and an asset with both", () => {
    before(() => {
      const both = [
        stage("concept", { label: "Drafts", gate: "owner", params: { files: ["concept.png"] } }),
        stage("shape", { label: "Shape", gate: "owner", params: { files: ["try-1.glb"] } }),
      ];
      const tub = (seed: number) => [
        stage("shape", { label: "Shape", gate: "owner", params: { seed, files: ["try-1.glb"] } }),
      ];
      for (const spec of [
        batch(world, "jug-1", ["jug"], both),
        batch(world, "kiln-1", ["kiln"], both.slice(0, 1)),
        batch(world, "tub-1", ["tub"], tub(1)),
        batch(world, "tub-2", ["tub"], tub(2), { round: "r2" }),
      ])
        assert.equal(addBatch(world, spec).code, 0);
      assert.equal(cli(world, "run").code, 0);
    });

    test("an address opens the step it names, also beside a filter that does not hold it", async () => {
      const shown = "document.querySelector('.inbox-detail h2')";
      for (const named of ["asset=tub&batch=tub-1&stage=shape", "asset=jug&batch=jug-1&stage=shape"])
        for (const filter of ["", "list=Shape&", "list=Drafts&", "type=2d&", "type=2d&list=Drafts&"]) {
          await browser.open(page(`/review?${filter}${named}`), `${shown} || document.querySelector('.inbox-missing')`);
          const open = await texts(".inbox-detail h2, .inbox-gate, [data-replaced]");
          assert.ok(
            open.includes(named.slice(6, 9)) && open.includes("Shape · round r1"),
            `${filter}${named}: ${open}`,
          );
          assert.equal(open.length, named.includes("tub") ? 3 : 2, `${filter}${named}: ${open}`);
        }
    });

    test("a newer picture of the asset on screen leaves the filter as the person set it", async () => {
      await browser.evaluate("localStorage.setItem('review-mode:demo', 'one')");
      await browser.open(page("/review?type=2d&list=Drafts"), NOTE);
      const kiln = `document.querySelector('.inbox-item[data-asset="kiln"]')`;
      await browser.evaluate(`${kiln}.click()`);
      await browser.until(
        "document.querySelector('.inbox-detail h2').textContent === 'kiln'",
        "the picture of the kiln",
      );
      const filters = await pressed();
      const drawn = stage("concept", { label: "Drafts", gate: "owner", params: { seed: 2, files: ["concept.png"] } });
      assert.equal(addBatch(world, batch(world, "kiln-2", ["kiln"], [drawn], { round: "r2" })).code, 0);
      assert.equal(cli(world, "run").code, 0);
      await browser.until("document.querySelector('[data-replaced]')", "the note that it was replaced", LIVE_UPDATE_MS);
      assert.deepEqual(await texts(".inbox-detail h2"), ["kiln"]);
      assert.deepEqual(await pressed(), filters);
      await browser.evaluate("localStorage.clear()");
    });

    test("a picture that reaches the step of the model on screen takes neither the page nor the note", async () => {
      await browser.evaluate("localStorage.setItem('review-mode:demo', 'one')");
      await browser.open(page("/review?list=Shape"), NOTE);
      const [asset] = await texts(".inbox-detail h2");
      const filter = await browser.evaluate("location.search");
      assert.equal(filter, "?list=Shape&type=3d");
      const pictures = Number((await texts('.rv-types [data-value="2d"] .count'))[0]);
      await browser.evaluate(`${NOTE}.focus()`);
      await browser.type("darker");
      add("shape-pictures-1", ["quill"], "shape", "Shape");
      await browser.until(
        `Number(document.querySelector('.rv-types [data-value="2d"] .count').textContent) === ${pictures + 1}`,
        "the new picture to be counted",
        LIVE_UPDATE_MS,
      );
      assert.deepEqual(await texts(".inbox-detail h2"), [asset]);
      assert.equal(await browser.evaluate(`${NOTE}.value`), "darker");
      assert.deepEqual(await pressed(), ["Shape 2", "3D 4"]);
      await browser.evaluate("localStorage.clear()");
    });
  });
});
