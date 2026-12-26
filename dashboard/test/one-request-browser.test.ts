import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import type { Server, ServerResponse } from "node:http";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { batch, stage } from "../../core/test/runner/support.ts";
import { Browser, findChromium } from "./browser.ts";
import { answer, emptyProject, fileOf } from "./command-support.ts";
import { startDashboard } from "./dashboard-server.ts";
import { holdingBack } from "./holding-back.ts";

const chromium = findChromium();
const GIVE_UP_MS = 15_000;
const TWO_REFRESHES_MS = 11_000;
const COUNT_WHAT_THE_PAGE_ASKS = `{
  const real = window.fetch;
  window.asks = [];
  window.fetch = (url, ...more) => {
    window.asks.push(new URL(url, location).pathname);
    return real(url, ...more);
  };
}`;
const PAGES: [string, string, string][] = [
  ["Activity", "activity", "/api/steps"],
  ["Ideas", "ideas", "/api/references"],
];

describe("an open page asks for no more than it needs", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let server: ChildProcess;
  let front: Server;
  let project: string;
  let release: (path: string) => void;
  let isHolding: (path: string) => boolean;
  let store: ReturnType<typeof emptyProject>;
  const held = new Set<string>();
  const streams = new Set<ServerResponse>();
  const asked: string[] = [];
  const timesAsked = (path: string) => asked.filter((each) => each === path).length;

  async function until(isTrue: () => boolean, what: string) {
    for (const end = Date.now() + GIVE_UP_MS; !isTrue(); await sleep(50))
      assert.ok(Date.now() < end, `gave up waiting for ${what}: ${asked.join(" ")}`);
  }

  async function holdTheNext(address: string, asks: string): Promise<number> {
    await browser.evaluate(COUNT_WHAT_THE_PAGE_ASKS);
    held.add(address);
    await until(() => isHolding(address), `a held request for ${address}`);
    return browser.evaluate<number>(asks);
  }

  const turn = (state: "hidden" | "visible") =>
    browser.evaluate(`{
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "${state}" });
      Object.defineProperty(document, "hidden", { configurable: true, value: ${state === "hidden"} });
      document.dispatchEvent(new Event("visibilitychange"));
    }`);

  before(async () => {
    store = emptyProject();
    answer(store, "batch", "add", fileOf("mugs.json", batch(store.world, "mugs", ["mug"], [stage("concept")])));
    answer(store, "idea", "add", "--title", "Lantern", "--note", "Brass");
    const dashboard = await startDashboard(["--config", store.config]);
    server = dashboard.server;
    const proxied = await holdingBack(dashboard.port, held, asked, streams);
    ({ front, release, isHolding } = proxied);
    project = `${proxied.base}/p/demo`;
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

  for (const [name, page, address] of PAGES)
    test(`${name} does not ask again before the last answer came`, async () => {
      await browser.open(`${project}/${page}`, "document.querySelector('main h1')");
      await until(() => streams.size === 1, "the event stream");
      const asks = `window.asks.filter((path) => path.endsWith("${address}")).length`;
      const asksUntilHeld = await holdTheNext(address, asks);
      await sleep(TWO_REFRESHES_MS);
      assert.equal(await browser.evaluate(asks), asksUntilHeld);
      release(address);
      await browser.until(`${asks} > ${asksUntilHeld}`, "a refresh once the answer came", GIVE_UP_MS);
    });

  test("a read after a live update that brought a change does not wait for one sent before it", async () => {
    await browser.open(`${project}/activity`, "document.querySelector('main h1')");
    await until(() => streams.size === 1, "the event stream");
    const asks = "window.asks.filter((path) => path.endsWith('/api/steps')).length";
    const asksUntilHeld = await holdTheNext("/api/steps", asks);
    answer(store, "batch", "add", fileOf("cups.json", batch(store.world, "cups", ["cup"], [stage("concept")])));
    await browser.until(`${asks} > ${asksUntilHeld}`, "a read sent after the change", GIVE_UP_MS);
    release("/api/steps");
  });

  test("a hidden tab closes its event stream and asks nothing, and catches up when it is shown", async () => {
    const shown = "document.querySelector('main').textContent";
    await browser.open(`${project}/activity`, `${shown}.includes("mug")`);
    await until(() => streams.size === 1, "the event stream");
    await turn("hidden");
    await until(() => streams.size === 0, "the event stream to close");
    await sleep(500);
    asked.length = 0;
    answer(store, "batch", "add", fileOf("jugs.json", batch(store.world, "jugs", ["jug"], [stage("concept")])));
    await sleep(TWO_REFRESHES_MS);
    assert.deepEqual(asked, []);
    await turn("visible");
    await browser.until(`${shown}.includes("jug")`, "the asset added meanwhile", GIVE_UP_MS);
    assert.equal(timesAsked("/events"), 1);
    assert.equal(streams.size, 1);
  });

  test("a tab shown again reads its page once more, also when the counts are the ones it left with", async () => {
    await browser.open(`${project}/review`, "document.querySelector('main h1')");
    await until(() => streams.size === 1, "the event stream");
    await sleep(1500);
    await turn("hidden");
    await until(() => streams.size === 0, "the event stream to close");
    asked.length = 0;
    await turn("visible");
    await until(() => timesAsked("/api/review") > 0, "the page to be read again");
    await sleep(1500);
    assert.equal(timesAsked("/api/review"), 1);
    assert.equal(timesAsked("/events"), 1);
  });

  test("a For agents panel opened before the summary came stays open when the page is drawn again", async () => {
    const fold = "document.querySelector('.agents-fold')";
    for (const path of ["/api/summary", "/api/direction"]) held.add(path);
    await browser.open(`${project}/settings/style`, fold);
    await browser.evaluate(`${fold}.querySelector("summary").click()`);
    await browser.until(`${fold}.open`, "the panel to open", GIVE_UP_MS);
    release("/api/summary");
    await until(() => timesAsked("/api/direction") > 0, "the direction to be asked for");
    release("/api/direction");
    await browser.until(
      `!document.querySelector(".style-facts").textContent.includes("Loading")`,
      "the direction to be drawn",
      GIVE_UP_MS,
    );
    assert.equal(await browser.evaluate(`${fold}.open`), true);
  });

  test("a page that Back restores connects once and is read again", async () => {
    await browser.open(`${project}/review`, "document.querySelector('main h1')");
    await until(() => streams.size === 1, "the event stream");
    await sleep(1500);
    await browser.evaluate(`{
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    }`);
    await turn("hidden");
    await until(() => streams.size === 0, "the event stream to close");
    asked.length = 0;
    await turn("visible");
    await browser.evaluate(`{
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    }`);
    await until(() => timesAsked("/api/review") > 0, "the page to be read again");
    await sleep(1500);
    assert.equal(timesAsked("/api/review"), 1);
    assert.equal(timesAsked("/events"), 1);
  });

  test("the image review shows no loading text while a tab shown again reads it again", async () => {
    await browser.open(`${project}/review?gate=images`, "document.querySelector('main h1')");
    await until(() => streams.size === 1, "the event stream");
    await sleep(1500);
    await turn("hidden");
    await until(() => streams.size === 0, "the event stream to close");
    held.add("/api/review");
    asked.length = 0;
    await turn("visible");
    await until(() => timesAsked("/api/review") > 0, "the page to be read again");
    await sleep(300);
    assert.doesNotMatch(await browser.evaluate<string>("document.querySelector('main').textContent"), /Loading/);
    release("/api/review");
  });

  describe("what a tab shown again could not read", () => {
    const sameUpdate = () =>
      browser.evaluate(`window.live.dispatchEvent(new MessageEvent("update", { data: window.lastUpdate }))`);

    beforeEach(async () => {
      await browser.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `window.EventSource = class extends EventSource {
          constructor(url) {
            super(url);
            window.live = this;
            this.addEventListener("update", ({ data }) => { window.lastUpdate = data; });
          }
        };`,
      });
      await browser.open(`${project}/review?gate=images`, "document.querySelector('main h1')");
      await browser.until("window.lastUpdate", "the first live update", GIVE_UP_MS);
      await sleep(1500);
      await turn("hidden");
      await until(() => streams.size === 0, "the event stream to close");
      asked.length = 0;
      await browser.evaluate("window.lastUpdate = undefined");
    });

    test("is read at the next live update when the read failed", async () => {
      await browser.evaluate(`{
        const real = window.fetch;
        window.fetch = (url, ...more) => {
          if (!String(url).endsWith("/api/review")) return real(url, ...more);
          window.fetch = real;
          window.hasFailed = true;
          return Promise.resolve(new Response("{}", { status: 500 }));
        };
      }`);
      await turn("visible");
      await browser.until("window.hasFailed && window.lastUpdate", "the failed read", GIVE_UP_MS);
      await sleep(500);
      assert.equal(timesAsked("/api/review"), 0);
      await sameUpdate();
      await until(() => timesAsked("/api/review") === 1, "the page to be read again");
    });

    test("is read once a comment box has lost the focus", async () => {
      await browser.evaluate(`document.body.append(document.createElement("textarea"))`);
      await browser.evaluate(`document.querySelector("body > textarea").focus()`);
      await turn("visible");
      await browser.until("window.lastUpdate", "the live update", GIVE_UP_MS);
      await sleep(500);
      assert.equal(timesAsked("/api/review"), 0);
      await browser.evaluate(`document.querySelector("body > textarea").blur()`);
      await sameUpdate();
      await until(() => timesAsked("/api/review") === 1, "the page to be read again");
    });
  });

  test("a page opened in a hidden tab opens its event stream when it is shown", async () => {
    await browser.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
        Object.defineProperty(document, "hidden", { configurable: true, value: true });`,
    });
    await browser.open(`${project}/review`, "document.querySelector('main h1')");
    await sleep(1500);
    assert.equal(timesAsked("/events"), 0);
    await turn("visible");
    await until(() => streams.size === 1, "the event stream");
    assert.equal(timesAsked("/events"), 1);
  });
});
