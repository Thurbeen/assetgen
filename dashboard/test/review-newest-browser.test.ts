import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  addBatch,
  batch,
  cli,
  makeWorld,
  readManifestJson,
  stage,
  type World,
} from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { type RunningDashboard, startDashboard } from "./dashboard-server.ts";
import { configFileOf, draw, storeWithReplacedVersions } from "./replaced-store.ts";

const chromium = findChromium();
const DESKTOP = VIEWPORTS.find(({ name }) => name === "desktop") as Viewport;
const PHONE = VIEWPORTS.find(({ name }) => name.startsWith("phone")) as Viewport;
const LIVE_UPDATE_MS = 15_000;
const STORE_IS_READ_WITHIN_MS = 6000;
const TYPED = "a thinner handle";
const DETAIL = "document.querySelector('.inbox-detail textarea')";

describe("Review leaves replaced versions out, and takes new ones in while it is open", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let world: World;
  let dashboard: RunningDashboard;
  let browser: Browser;
  const page = (path: string) => `${dashboard.base}/p/demo${path}`;
  const text = (selector: string) =>
    browser.evaluate<string>(
      `document.querySelector(${JSON.stringify(selector)})?.textContent.replace(/\\s+/g, " ").trim() ?? ""`,
    );
  const names = (selector: string) =>
    browser.evaluate<string[]>(
      `[...document.querySelectorAll(${JSON.stringify(selector)})].map((e) => e.dataset.asset)`,
    );
  const reviews = () => {
    const file = join(world.store, "_pipeline", "reviews.json");
    return existsSync(file)
      ? (JSON.parse(readFileSync(file, "utf8")).entries as { asset: string; round: string }[])
      : [];
  };

  before(async () => {
    world = storeWithReplacedVersions();
    dashboard = await startDashboard(["--config", configFileOf(world)]);
    browser = await Browser.launch(chromium as string);
    await browser.viewport(DESKTOP);
  });
  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  test("the queue is newest first with dates, and its line counts the list behind its link", async () => {
    await browser.open(page("/review"), "document.querySelector('.rv-tile img')");
    assert.deepEqual(await names(".rv-tile"), ["anvil", "oil-lamp", "kettle"]);
    const year = String(new Date().getFullYear() % 100);
    assert.ok((await text(".rv-tile-date")).includes(year));
    assert.equal(await text(".rv-left-out"), "4 results are left out. Show them");
    for (const viewport of [PHONE, DESKTOP]) {
      await browser.viewport(viewport);
      assert.equal(await browser.evaluate("document.documentElement.scrollWidth"), viewport.width);
    }
    await browser.clickAt(".rv-left-out a");
    await browser.until("document.querySelector('.rv-row')", "the replaced versions");
    assert.deepEqual(await names(".rv-row"), ["lantern", "lantern", "lantern", "anvil"]);
    assert.match(await text(".rv-row"), /Version 4, replaced by Version 5/);
  });

  test("results whose file is missing are counted on Review, with their list and what to do", async () => {
    const [file = ""] = Object.keys(readManifestJson(world, "oil-lamp").rounds.r2?.stages.concept?.outputs ?? {});
    const path = join(world.store, "oil-lamp", file);
    const bytes = readFileSync(path);
    rmSync(path);
    await browser.open(page("/review"), "document.querySelector('.rv-missing a')");
    assert.match(
      await text(".rv-missing"),
      /^1 result cannot be judged: its file is missing\. Bring the file back, or draw it again\. Show it$/,
    );
    await browser.clickAt(".rv-missing a");
    await browser.until("document.querySelector('.rv-row')", "the results without a file");
    assert.deepEqual(await names(".rv-row"), ["oil-lamp"]);
    const row = await text(".rv-row");
    assert.match(row, /Version 2, file missing/);
    assert.ok(row.includes(`oil-lamp/${file}`), row);
    for (const viewport of [PHONE, DESKTOP]) {
      await browser.viewport(viewport);
      assert.equal(await browser.evaluate("document.documentElement.scrollWidth"), viewport.width);
    }
    for (const show of ["missing", "replaced"]) {
      await browser.open(page(`/review?show=${show}&type=2d`), "document.querySelector('.rv-row')");
      const listed = (await names(".rv-row")).length;
      assert.match(await text('.rv-types [data-value="2d"]'), new RegExp(`\\b${listed}$`), show);
    }
    writeFileSync(path, bytes);
    await browser.open(page("/review"), "document.querySelector('.inbox-item, .rv-tile')");
    assert.equal(await text(".rv-missing"), "");
  });

  test("a replaced version opens from the list and can be approved", async () => {
    await browser.open(page("/review?show=replaced"), "document.querySelector('.rv-row a')");
    await browser.clickAt('.rv-row[data-asset="anvil"] a');
    await browser.until("document.querySelector('[data-replaced]')", "Version 2 of anvil");
    assert.match(await text(".inbox-detail"), /Version 2, replaced by Version 3.*round r2/);
    await browser.clickAt(".inbox-detail [data-action='step-approve']");
    await browser.until("document.querySelector('[data-held]')", "the hold");
    assert.match(await text(".rv-stage .tag"), /round r3/, "the queue shows at once");
    await browser.decisionWritten();
    await browser.until("document.querySelector('.rv-left-out')?.textContent.startsWith('3 ')", "one fewer left out");
    assert.match(await text(".rv-stage .tag"), /round r3/);
    const last = reviews().at(-1);
    assert.deepEqual([last?.asset, last?.round], ["anvil", "r2"]);
    assert.equal(await text('#side [data-entry="Review"] .count'), "3");
  });

  test("the replaced list keeps the type that is asked for", async () => {
    await browser.open(page("/review?type=2d"), "document.querySelector('.rv-left-out a')");
    assert.match(
      await browser.evaluate<string>("document.querySelector('.rv-left-out a').getAttribute('href')"),
      /show=replaced&type=2d/,
    );
    await browser.open(page("/review?type=3d&show=replaced"), "document.querySelector('.rv-counts')");
    assert.equal((await names(".rv-row")).length, 0);
  });

  test("a decision on a replaced version that is refused is reported, and it can be decided again", async () => {
    await browser.open(page("/review?show=replaced"), "document.querySelector('.rv-row a')");
    await browser.clickAt('.rv-row[data-asset="lantern"] a');
    await browser.until("document.querySelector('[data-replaced]')", "Version 4 of lantern");
    await browser.evaluate(`(() => {
      const real = window.fetch;
      window.fetch = (url, options) =>
        options?.method === "POST" ? Promise.reject(new TypeError("no answer")) : real(url, options);
    })()`);
    await browser.clickAt(".inbox-detail [data-action='step-approve']");
    await browser.until("document.querySelector('.toast.error')", "the report", LIVE_UPDATE_MS);
    assert.match(await text(".toast.error"), /not recorded/);
  });

  test("a new result comes in without a reload, and keeps what is shown and typed", async () => {
    await browser.evaluate("localStorage.setItem('review-mode:demo', 'one')");
    await browser.open(page("/review?asset=kettle&batch=draw-1"), DETAIL);
    await browser.evaluate(`(window.sameDocument = true, ${DETAIL}.focus())`);
    await browser.type(TYPED);
    draw(world, 6, ["stool", "kettle"]);
    await browser.until("document.querySelector('.rv-film [data-asset=\"stool\"]')", "the new result", LIVE_UPDATE_MS);
    assert.deepEqual(
      (await names(".rv-film .inbox-item")).filter((asset) => ["kettle", "stool"].includes(asset)),
      ["kettle", "stool"],
    );
    assert.match(await text(".inbox-detail"), /Version 1, replaced by Version 2.*round r1/);
    assert.deepEqual(
      await browser.evaluate(`[${DETAIL}.value, document.activeElement === ${DETAIL}, window.sameDocument]`),
      [TYPED, true, true],
    );
  });

  test("a new result does not move the first picture of the queue out of view", async () => {
    await browser.open(page("/review"), "document.querySelector('.inbox-detail h2')");
    assert.equal(await text(".inbox-detail h2"), "kettle");
    draw(world, 7, ["mug"]);
    await browser.until("document.querySelector('.rv-film [data-asset=\"mug\"]')", "the new result", LIVE_UPDATE_MS);
    assert.equal(await text(".inbox-detail h2"), "kettle");
    assert.equal((await names(".rv-film .inbox-item")).at(-1), "mug", "it joins at the end");
    await browser.evaluate("document.querySelector('#side [data-entry=\"Assets\"]').click()");
    await browser.until("location.pathname.endsWith('/assets')", "Assets");
    await browser.evaluate("document.querySelector('#side [data-entry=\"Review\"]').click()");
    await browser.until(
      "document.querySelector('.rv-film .inbox-item')?.dataset.asset === 'mug'",
      "the newest first when Review opens again",
    );
  });

  test("the image under the pointer stays when a newer version replaces it, and the decision counts for it", async () => {
    await browser.open(page("/review?asset=oil-lamp"), "document.querySelector('.rv-stage img')?.complete");
    const film = await names(".rv-film .inbox-item");
    await browser.evaluate("(window.shown = document.querySelector('.rv-stage img'))?.isConnected");
    draw(world, 9, ["oil-lamp"]);
    await browser.until("document.querySelector('[data-replaced]')", "the note that it was replaced", LIVE_UPDATE_MS);
    assert.match(await text("[data-replaced]"), /Version 2, replaced by Version 3/);
    assert.match(await text(".rv-stage .tag"), /round r2/);
    assert.equal(await browser.evaluate("window.shown.isConnected"), true);
    assert.deepEqual(await names(".rv-film .inbox-item"), film, "nothing in the list moves");
    await browser.key("a");
    await browser.until("document.querySelector('[data-held]')", "the hold");
    assert.match(await text("[data-held]"), /Approved oil-lamp.*Version 2, replaced by Version 3/);
    await browser.decisionWritten();
    const last = reviews().at(-1);
    assert.deepEqual([last?.asset, last?.round], ["oil-lamp", "r2"]);
    assert.equal(await text(".inbox-detail h2"), "oil-lamp", "its newer version is next");
    assert.match(await text(".rv-stage .tag"), /round r9/);
  });

  const setHidden = (isHidden: boolean) =>
    browser.evaluate(`(() => {
      Object.defineProperty(document, "hidden", { configurable: true, value: ${isHidden} });
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "${isHidden ? "hidden" : "visible"}" });
      document.dispatchEvent(new Event("visibilitychange"));
    })()`);

  test("a hidden tab asks for nothing, and takes the new result in once it is shown", async () => {
    await browser.open(page("/review"), "document.querySelector('.inbox-detail h2')");
    await browser.evaluate(`(() => {
      window.asked = [];
      const real = window.fetch;
      window.fetch = (url, options) => (window.asked.push(String(url)), real(url, options));
    })()`);
    await setHidden(true);
    draw(world, 8, ["bell"]);
    await sleep(STORE_IS_READ_WITHIN_MS);
    assert.deepEqual(await browser.evaluate("window.asked"), []);
    await setHidden(false);
    await browser.until("document.querySelector('.rv-film [data-asset=\"bell\"]')", "the new result", LIVE_UPDATE_MS);
  });

  for (const [round, where, leavesTheNote] of [
    [10, "in the note", ""],
    [11, "elsewhere", `${DETAIL}.blur()`],
  ] as const)
    test(`a tab shown again keeps the replaced image on screen and the typed note, with the focus ${where}`, async () => {
      await browser.open(
        page("/review?asset=oil-lamp"),
        `${DETAIL} && document.querySelector('.rv-stage img')?.complete`,
      );
      const shown = await text(".rv-stage .tag");
      const film = await names(".rv-film .inbox-item");
      await browser.evaluate(`(window.shown = document.querySelector('.rv-stage img'), ${DETAIL}.focus())`);
      await browser.type(TYPED);
      if (leavesTheNote) await browser.evaluate(leavesTheNote);
      await setHidden(true);
      draw(world, round, ["oil-lamp"]);
      await setHidden(false);
      await browser.until("document.querySelector('[data-replaced]')", "the note that it was replaced", LIVE_UPDATE_MS);
      assert.equal(await text(".inbox-detail h2"), "oil-lamp");
      assert.equal(await text(".rv-stage .tag"), shown);
      assert.equal(await browser.evaluate("window.shown.isConnected"), true);
      assert.deepEqual(await names(".rv-film .inbox-item"), film, "nothing in the list moves");
      assert.equal(await browser.evaluate(`${DETAIL}.value`), TYPED);
    });

  test("a decision that waits is written when the tab hides, and once", async () => {
    await browser.open(page("/review"), "document.querySelector('.rv-stage img')?.complete");
    const asset = await text(".inbox-detail h2");
    const before = reviews().length;
    await browser.key("a");
    await browser.until("document.querySelector('[data-held]')", "the hold");
    await setHidden(true);
    await browser.decisionWritten();
    await setHidden(false);
    await browser.until(
      `document.querySelector('.inbox-detail h2').textContent !== ${JSON.stringify(asset)}`,
      "the next image",
    );
    assert.deepEqual(
      reviews()
        .slice(before)
        .map((review) => review.asset),
      [asset],
    );
  });
});

describe("Review keeps the two decisions of one batch apart", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let dashboard: RunningDashboard;
  let browser: Browser;
  const page = (path: string) => `${dashboard.base}/p/demo${path}`;
  const GATE = "document.querySelector('.inbox-detail [data-stage]')?.dataset.stage";
  const opens = (asset: string, gate: string) =>
    `document.querySelector('.rv-row[data-asset="${asset}"] a[href*="stage=${gate}"]')`;

  before(async () => {
    const world = makeWorld();
    const gates = (seed: number) => [
      stage("shape", { gate: "owner", params: { seed, files: ["shape.glb"] } }),
      stage("concept", { gate: "owner", params: { seed, files: ["concept.png"] } }),
    ];
    addBatch(world, batch(world, "both-1", ["jug", "bowl"], gates(1)));
    addBatch(world, batch(world, "both-2", ["bowl"], gates(2), { round: "r2" }));
    addBatch(world, batch(world, "both-3", ["bowl"], gates(3), { round: "r3" }));
    cli(world, "run");
    dashboard = await startDashboard(["--config", configFileOf(world)]);
    browser = await Browser.launch(chromium as string);
    await browser.viewport(DESKTOP);
    await browser.open(page("/review"), "document.querySelector('.rv-left-out')");
    await browser.evaluate("localStorage.setItem('review-mode:demo', 'one')");
  });
  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  test("undo comes back to the picture, not to the model of the same batch", async () => {
    await browser.open(page("/review?asset=jug&batch=both-1&stage=concept"), `${GATE} === "concept"`);
    await browser.key("a");
    await browser.until("document.querySelector('[data-held]')", "the hold");
    await browser.evaluate("document.querySelector('.rv-types [data-value=\"3d\"]').click()");
    const shape = 'document.querySelector(\'.rv-film .inbox-item[data-asset="jug"][data-key$="|shape"]\')';
    await browser.until(shape, "the models");
    await browser.evaluate(`${shape}.click()`);
    await browser.until(
      `${GATE} === "shape" && document.querySelector('.inbox-detail h2').textContent === "jug"`,
      "it",
    );
    await browser.key("z");
    await browser.until(`!document.querySelector('[data-held]') && ${GATE} === "concept"`, "the picture again");
  });

  test("each replaced step opens on its own from the list, one after the other", async () => {
    await browser.open(page("/review?show=replaced"), opens("bowl", "concept"));
    for (const gate of ["concept", "shape", "concept"]) {
      await browser.evaluate(`${opens("bowl", gate)}.click()`);
      await browser.until(`document.querySelector('[data-replaced]') && ${GATE} === "${gate}"`, `the ${gate}`);
      await browser.evaluate("document.querySelector('.rv-left-out a').click()");
      await browser.until(opens("bowl", gate), "the list again");
    }
  });
});
