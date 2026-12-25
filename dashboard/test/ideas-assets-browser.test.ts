import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { after, before, describe, test } from "node:test";
import { cube, scratchFolder, writeGlb, writePng } from "../../core/test/mesh/shapes.ts";
import { batch, stage } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { answer, emptyProject, fileOf, type Side } from "./command-support.ts";
import { startDashboard } from "./dashboard-server.ts";
import { BIG, bigIdeasStore, drawnByHand } from "./ideas-store.ts";

const chromium = findChromium();
const sized = (name: string) => VIEWPORTS.find((v) => v.name === name) as Viewport;
const DESKTOP = sized("desktop");
const PHONE = sized("phone-390");
const CHAT = ["--session", "evening chat"];

const group = (name: string) => `.idea-group[data-group="${name}"]`;
const family = (name: string) => `.idea-family[data-family="${name}"]`;
const namesIn = (place: string) =>
  `[...document.querySelectorAll('${place} .asset-tile .asset-name')].map((name) => name.textContent)`;
const tile = (name: string) =>
  `[...document.querySelectorAll('.asset-tile')].find((one) => one.querySelector('.asset-name').textContent === '${name}')`;
const GROUPS = "[...document.querySelectorAll('.idea-group')].map((one) => one.dataset.group)";
const FAMILIES =
  "[...document.querySelectorAll('.idea-family')].map((one) => [one.dataset.family, one.querySelector('.idea-count').textContent, one.querySelector('button').getAttribute('aria-expanded')])";
const SIDEWAYS = "document.documentElement.scrollWidth - document.documentElement.clientWidth";

describe("the Ideas board shows which assets come from an idea", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let server: ChildProcess;
  let at: Side;
  let ideas: string;
  const openBoard = () => browser.open(ideas, "document.querySelector('.asset-tile .state-chip')");
  const addIdea = (title: string, inGroup: string) =>
    answer<{ id: string }>(at, "idea", "add", "--title", title, "--note", title, "--group", inGroup).id;
  const propose = (rows: object[]) =>
    answer(
      at,
      "asset",
      "propose",
      fileOf(
        "rows.json",
        rows.map((row) => ({ kind: "prop", prompt: "A harbour prop", entries: [], ...row })),
      ),
      ...CHAT,
    );
  const search = async (words: string) => {
    await browser.clickAt("#idea-search");
    await browser.evaluate("document.querySelector('#idea-search').select()");
    await browser.type(words);
  };

  before(async () => {
    at = emptyProject();
    const picture = writePng(scratchFolder(), "drawing", 48, 48, (x, y) => [x * 4, y * 4, 140, 255]);
    const drawn = [{ id: "lantern", kind: "prop", params: { concept: { copies: { "concept.png": picture } } } }];
    answer(
      at,
      "batch",
      "add",
      fileOf("b.json", batch(at.world, "drawn", drawn, [stage("concept", { gate: "owner" })])),
    );
    answer(at, "batch", "run", "drawn");
    const waiting = ["a", "b", "c", "d", "e", "f"].map((n) => ({ id: `crate-${n}`, kind: "prop", params: {} }));
    answer(at, "batch", "add", fileOf("w.json", batch(at.world, "waiting", waiting, [stage("concept")])));
    drawnByHand(at, "rope-coil");
    const queued = [{ id: "anchor", kind: "prop", params: {} }];
    answer(at, "batch", "add", fileOf("q.json", batch(at.world, "queued", queued, [stage("concept")])));
    const model = await writeGlb(scratchFolder(), "bollard", [cube()]);
    answer(at, "asset", "add-model", "bollard", model, "--still", picture, "--kind", "prop");
    const glass = addIdea("Glass", "Lights");
    const brass = addIdea("Brass", "Lights");
    const plank = addIdea("Plank", "Cargo");
    addIdea("Fog", "Weather");
    answer(at, "asset", "link", "bollard", addIdea("Mooring", "Dock"), ...CHAT);
    answer(at, "asset", "link", "anchor", brass, ...CHAT);
    answer(at, "asset", "link", "lantern", glass, brass, ...CHAT);
    answer(at, "asset", "link", "rope-coil", glass, ...CHAT);
    for (const { id } of waiting) answer(at, "asset", "link", id, plank, ...CHAT);
    propose([
      { name: "buoy", entries: [glass, brass], ends_as: "3d" },
      { name: "gangway", entries: [plank] },
      { name: "gull", family: "Birds", ends_as: "2d" },
      { name: "heron", family: "Birds" },
      { name: "net" },
    ]);
    const dashboard = await startDashboard(["--config", at.config]);
    server = dashboard.server;
    ideas = `${dashboard.base}/p/demo/ideas`;
    browser = await Browser.launch(chromium as string);
    await browser.viewport(DESKTOP);
  });

  after(async () => {
    await browser?.close();
    server?.kill();
  });

  test("a group shows each of its assets once, with its state, then the wanted ones", async () => {
    await openBoard();
    assert.deepEqual(await browser.evaluate(namesIn(group("Lights"))), ["lantern", "anchor", "rope-coil", "buoy"]);
    assert.equal(
      await browser.evaluate(`${tile("lantern")}.querySelector('.state-chip').textContent`),
      "waiting for you",
    );
    assert.match(await browser.evaluate<string>(`${tile("lantern")}.querySelector('.pic img').src`), /\/thumb\//);
    assert.match(await browser.evaluate<string>(`${tile("lantern")}.textContent`), /by .*evening chat/);
    assert.match(
      await browser.evaluate<string>(`${tile("buoy")}.textContent`),
      /3D\s*buoy\s*wanted\s*by .*evening chat/,
    );
    assert.equal(await browser.evaluate(`${tile("buoy")}.querySelector('.state-chip, img')`), null);
    assert.match(
      await browser.evaluate<string>(`document.querySelector('${group("Weather")}').textContent`),
      /no asset yet/,
    );
  });

  test("a tile leads to the asset with its type, and a wanted one to its row on the list", async () => {
    await openBoard();
    await browser.evaluate(`${tile("lantern")}.querySelector('a').click()`);
    await browser.until("document.querySelector('.asset-panel')", "the asset's panel");
    assert.equal(await browser.evaluate("location.pathname + location.search"), "/p/demo/assets?type=2d&asset=lantern");
    await openBoard();
    await browser.evaluate(`${tile("buoy")}.querySelector('a').click()`);
    await browser.until("document.querySelector('.asset-list')", "the asset list");
    const row = "document.querySelector(location.hash)";
    assert.equal(await browser.evaluate(`${row}.querySelector('[name="name"]').value`), "buoy");
    await browser.until(`${row}.getBoundingClientRect().top < innerHeight`, "the row on the screen");
  });

  test("an asset with a model shows its still and opens on its 3D side", async () => {
    await openBoard();
    const bollard = tile("bollard");
    assert.equal(await browser.evaluate(`${bollard}.querySelector('.idea-type').textContent`), "3D");
    assert.match(await browser.evaluate<string>(`${bollard}.querySelector('img').src`), /still/);
    assert.match(await browser.evaluate<string>(`${bollard}.querySelector('a').href`), /type=3d&asset=bollard/);
  });

  test("a tile claims no type or state while the pipeline's answer is missing", async () => {
    const { identifier } = await browser.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `const real = fetch; window.fetch = (url, ...more) => String(url).endsWith("/api/board") ? Promise.reject(new TypeError("no answer")) : real(url, ...more);`,
    });
    try {
      await browser.open(ideas, "document.querySelector('.asset-tile')");
      assert.equal(await browser.evaluate(`${tile("bollard")}.querySelector('.idea-type, .state-chip')`), null);
      assert.match(
        await browser.evaluate<string>(`${tile("bollard")}.querySelector('a').href`),
        /assets\?asset=bollard$/,
      );
    } finally {
      await browser.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    }
  });

  test("the board is drawn once, when every answer of the page has arrived", async () => {
    const { identifier } = await browser.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `const real = fetch;
        const held = new Promise((done) => { window.answer = done; });
        window.fetch = async (url, ...more) => {
          if (String(url).endsWith("/api/capabilities")) await held;
          const answer = await real(url, ...more);
          if (String(url).endsWith("/api/board")) await new Promise((late) => setTimeout(late, 1000)), (window.boardCame = true);
          return answer;
        };`,
    });
    try {
      await browser.open(ideas, "window.answer");
      const cards = "document.querySelectorAll('.idea-card').length";
      await browser.until("window.boardCame", "the board's answer");
      await new Promise((drawn) => setTimeout(drawn, 500));
      assert.equal(await browser.evaluate(cards), 0, "nothing to click is drawn before the page has loaded");
      await browser.evaluate("window.answer()");
      await browser.until(`${cards} > 0`, "the board");
      assert.notEqual(await browser.evaluate(`${tile("lantern")}.querySelector('.state-chip')`), null);
    } finally {
      await browser.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    }
  });

  for (const width of [390, 761, 1100, 1279, 1280, 1440])
    test(`no state is cut off at ${width} px`, async () => {
      await browser.viewport({ ...DESKTOP, width });
      await openBoard();
      const cut =
        "[...document.querySelectorAll('.idea-assets .asset-chips')].filter((e) => e.scrollWidth > e.clientWidth).length";
      assert.equal(await browser.evaluate(cut), 0);
      assert.ok((await browser.evaluate<number>(SIDEWAYS)) <= 0);
      await browser.viewport(DESKTOP);
    });

  test("more tiles open in place and stay open when an agent changes the board", async () => {
    await openBoard();
    const more = `${group("Cargo")} [data-action="ideas-assets"]`;
    const cargo = namesIn(group("Cargo"));
    const all = ["crate-a", "crate-b", "crate-c", "crate-d", "crate-e", "crate-f", "gangway"];
    assert.deepEqual(await browser.evaluate(cargo), all.slice(0, 6));
    assert.equal(await browser.evaluate(`document.querySelector('${more}').textContent`), "+1 more");
    await browser.clickAt(more);
    await browser.until(`${cargo}.length === 7`, "every tile of the group");
    assert.deepEqual(await browser.evaluate(cargo), all);

    await browser.clickAt(`${family("Birds")} button`);
    await browser.until(`${namesIn(family("Birds"))}.length === 2`, "the opened family");
    const birds = `Math.round(document.querySelector('${family("Birds")}').getBoundingClientRect().top)`;
    const seenAt = await browser.evaluate<number>(birds);
    propose([{ name: "tern", family: "Birds" }]);
    await browser.until(`${namesIn(family("Birds"))}.length === 3`, "the refresh");
    assert.equal(await browser.evaluate(`${cargo}.length`), 7);
    assert.equal(await browser.evaluate(birds), seenAt);
  });

  test("wanted assets with no idea are folded by family, with a count", async () => {
    await openBoard();
    const families = await browser.evaluate<string[][]>(FAMILIES);
    assert.deepEqual(
      families.map(([name, , open]) => [name, open]),
      [
        ["Birds", "false"],
        ["", "false"],
      ],
    );
    assert.equal(families[1]?.[1], "1");
    assert.match(await browser.evaluate<string>(`document.querySelector('${family("")}').textContent`), /no family/);
    assert.deepEqual(await browser.evaluate(namesIn(".idea-unlinked")), []);
  });

  test("a search by asset name finds the group the asset comes from", async () => {
    await openBoard();
    await search("rope-coil");
    await browser.until(`${GROUPS}.length === 1`, "one group");
    assert.deepEqual(await browser.evaluate(GROUPS), ["Lights"]);
    await search("gangway");
    await browser.until(`${GROUPS}[0] === "Cargo"`, "the group of the wanted asset");
    assert.equal((await browser.evaluate<string[]>(namesIn(group("Cargo"))))[0], "gangway");
    await search("heron");
    await browser.until(`${FAMILIES}.length === 1`, "one family");
    assert.deepEqual(await browser.evaluate(FAMILIES), [["Birds", "1", "false"]]);
    assert.doesNotMatch(
      await browser.evaluate<string>("document.querySelector('main').textContent"),
      /No idea matches/,
    );
  });

  test("a phone shows three tiles a group", async () => {
    await browser.viewport(PHONE);
    await openBoard();
    assert.equal(await browser.evaluate(`${namesIn(group("Cargo"))}.length`), 3);
    assert.ok((await browser.evaluate<number>(SIDEWAYS)) <= 0);
    await browser.viewport(DESKTOP);
  });
});

describe("the Ideas board of a large project", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let server: ChildProcess;
  let at: Side;
  let ideas: string;

  before(async () => {
    at = await bigIdeasStore();
    const dashboard = await startDashboard(["--config", at.config]);
    server = dashboard.server;
    ideas = `${dashboard.base}/p/demo/ideas`;
    browser = await Browser.launch(chromium as string);
  });

  after(async () => {
    await browser?.close();
    server?.kill();
  });

  for (const [viewport, most] of [
    [DESKTOP, 6],
    [PHONE, 3],
  ] as const)
    test(`draws a handful of tiles a group and no wanted family, at ${viewport.name}`, async () => {
      await browser.viewport(viewport);
      await browser.open(ideas, "document.querySelector('.asset-tile .state-chip')");
      const perGroup = await browser.evaluate<number[]>(
        "[...document.querySelectorAll('.idea-group')].map((one) => one.querySelectorAll('.asset-tile').length)",
      );
      assert.equal(perGroup.length, BIG.groups);
      assert.equal(Math.max(...perGroup), most);
      assert.equal(await browser.evaluate("document.querySelectorAll('.idea-family').length"), BIG.families);
      assert.deepEqual(await browser.evaluate(namesIn(".idea-unlinked")), []);
      assert.ok((await browser.evaluate<number>(SIDEWAYS)) <= 0);
    });

  test("a refresh far down the page keeps what the person looks at in place", async () => {
    await browser.viewport(PHONE);
    await browser.open(ideas, "document.querySelector('.asset-tile .state-chip')");
    const place = `Math.round(document.querySelector('${group("Pier 40")}').getBoundingClientRect().top)`;
    await browser.evaluate(`document.querySelector('${group("Pier 40")}').scrollIntoView()`);
    await browser.until(`${place} < 100`, "the group on the screen");
    await browser.evaluate("new Promise((drawn) => requestAnimationFrame(() => requestAnimationFrame(drawn)))");
    const seenAt = await browser.evaluate<number>(place);
    const mark = `document.querySelector('${group("Pier 0")} .asset-tile')`;
    await browser.evaluate(`${mark}.dataset.before = "refresh"`);
    answer(at, "asset", "unlink", "harbour-crate-1");
    await browser.until(`!${mark}.dataset.before`, "the refresh");
    assert.equal(await browser.evaluate(place), seenAt);
  });
});
