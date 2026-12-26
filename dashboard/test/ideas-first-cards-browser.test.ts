import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import type { Server, ServerResponse } from "node:http";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { scratchFolder, writePng } from "../../core/test/mesh/shapes.ts";
import { batch, stage } from "../../core/test/runner/support.ts";
import { Browser, findChromium } from "./browser.ts";
import { answer, emptyProject, fileOf } from "./command-support.ts";
import { startDashboard } from "./dashboard-server.ts";
import { holdingBack } from "./holding-back.ts";

const chromium = findChromium();
const CARD = "document.querySelector('.idea-card')";
const SUMMARY = "/api/summary";
const MONO_FONTS = ["/jetbrains-mono.woff2", "/jetbrains-mono-bold.woff2"];
const IDEAS_REQUESTS = ["/api/references", "/api/proposals", "/api/direction", "/api/board"];

describe("Ideas draws its board without waiting for the summary", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let server: ChildProcess;
  let front: Server;
  let ideas: string;
  let lantern: string;
  let release: (path: string) => void;
  const held = new Set<string>();
  const streams = new Set<ServerResponse>();
  const asked: string[] = [];
  const timesAsked = (path: string) => asked.filter((each) => each === path).length;
  const wasAsked = async (path: string) => {
    for (let waited = 0; !asked.includes(path) && waited < 8000; waited += 50) await setTimeout(50);
    assert.ok(asked.includes(path), `${path} is asked for: ${asked.join(" ")}`);
  };

  before(async () => {
    const at = emptyProject();
    const picture = writePng(scratchFolder(), "drawing", 48, 48, (x, y) => [x * 4, y * 4, 140, 255]);
    const drawn = [{ id: "lantern", kind: "prop", params: { concept: { copies: { "concept.png": picture } } } }];
    const waiting = batch(at.world, "drawn", drawn, [stage("concept", { gate: "owner" })]);
    answer(at, "batch", "add", fileOf("drawn.json", waiting));
    answer(at, "batch", "run", "drawn");
    lantern = answer<{ id: string }>(at, "idea", "add", "--title", "Lantern", "--note", "Brass", "--group", "Dock").id;
    answer(at, "idea", "add", "--title", "Rope coil", "--note", "Thick rope", "--group", "Dock");
    const dashboard = await startDashboard(["--config", at.config]);
    server = dashboard.server;
    const proxied = await holdingBack(dashboard.port, held, asked, streams);
    ({ front, release } = proxied);
    ideas = `${proxied.base}/p/demo/ideas`;
  });

  beforeEach(async () => {
    held.clear();
    asked.length = 0;
    browser = await Browser.launch(chromium as string);
  });

  afterEach(() => browser?.close());

  after(() => {
    front?.closeAllConnections();
    front?.close();
    server?.kill();
  });

  const views: [string, () => string, string][] = [
    ["the board", () => "", CARD],
    ["an open idea", () => `?idea=${lantern}`, "document.querySelector('.idea-panel')"],
    ["the Direction tab", () => "?tab=direction", "document.querySelector('.idea-tabs')"],
    ["the Asset list tab", () => "?tab=assets", "document.querySelector('.idea-tabs')"],
  ];
  for (const [name, query, drawn] of views)
    test(`${name} is drawn, and all it needs is asked for, while the summary is awaited`, async () => {
      for (const path of [SUMMARY, "/events", "/api/capabilities"]) held.add(path);
      await browser.open(`${ideas}${query()}`, drawn);
      for (const path of [...IDEAS_REQUESTS, SUMMARY]) await wasAsked(path);
      for (const path of IDEAS_REQUESTS) assert.ok(asked.indexOf(path) < asked.indexOf(SUMMARY), asked.join(" "));
    });

  test("the summary fills in the menu and the title, asks for no idea again, and moves no card, nor does a late font", async () => {
    for (const path of [SUMMARY, "/events", ...MONO_FONTS]) held.add(path);
    await browser.send("Page.addScriptToEvaluateOnNewDocument", { source: "window.setInterval = () => 0;" });
    await browser.send("Page.navigate", { url: ideas });
    await browser.until(CARD, "the cards");
    await wasAsked(SUMMARY);
    await browser.until(
      `${JSON.stringify([...IDEAS_REQUESTS, "/api/capabilities"])}.every((path) => performance.getEntriesByType("resource").some(({ name }) => name.endsWith(path)))`,
      "every answer but the summary",
    );
    const isLoaded = (font: string, weight = "") =>
      `[...document.fonts].some((face) => face.family.includes("${font}") && face.weight.startsWith("${weight}") && face.status === "loaded")`;
    await browser.until(
      `document.body.offsetHeight > 0 && ${isLoaded("Inter")} && ${isLoaded("Bricolage Grotesque")}`,
      "the other fonts",
    );
    const places = `JSON.stringify([...document.querySelectorAll('.idea-card')].map((card) => card.getBoundingClientRect()))`;
    const before = await browser.evaluate<string>(places);
    await browser.evaluate(`window.firstCard = ${CARD}`);
    assert.doesNotMatch(await browser.evaluate<string>("document.title"), /waiting for you/);
    release(SUMMARY);
    await browser.until("document.title.startsWith('(1 waiting for you) Ideas · Demo')", "the count in the title");
    assert.ok(await browser.evaluate("document.querySelector('#side [data-entry=Review] .count')"));
    assert.equal(await browser.evaluate<string>(places), before, "the summary moves no card");
    assert.equal(await browser.evaluate(isLoaded("JetBrains Mono")), false);
    for (const font of MONO_FONTS) release(font);
    await browser.until(`document.body.offsetHeight > 0 && ${isLoaded("JetBrains Mono", "400")}`, "the late font");
    assert.equal(await browser.evaluate<string>(places), before, "the late font moves no card");
    assert.equal(await browser.evaluate(`window.firstCard === ${CARD}`), true);
    await setTimeout(500);
    for (const path of IDEAS_REQUESTS) assert.equal(timesAsked(path), 1, asked.join(" "));
  });

  test("an answer that never comes does not keep the summary and the live updates back", async () => {
    held.add("/api/proposals");
    await browser.open(ideas, "document.querySelector('#side')");
    await wasAsked(SUMMARY);
    await wasAsked("/events");
  });

  test("a page opened from Ideas while its answers are awaited asks for the summary at once", async () => {
    for (const path of ["/api/references", "/events"]) held.add(path);
    await browser.open(ideas, "document.querySelector('#side [data-entry=Pipeline]')");
    await browser.send("Runtime.evaluate", { expression: "window.leftAt = performance.now()" });
    await browser.evaluate("document.querySelector('#side [data-entry=Pipeline]').click()");
    const summary = `performance.getEntriesByType("resource").find(({ name }) => name.endsWith("${SUMMARY}"))`;
    await browser.until(summary, "the summary");
    const waited = await browser.evaluate<number>(`${summary}.startTime - window.leftAt`);
    assert.ok(waited < 500, `the summary is asked for ${waited} ms after Ideas is left`);
  });
});
