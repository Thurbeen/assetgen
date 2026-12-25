import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { renameSync, writeFileSync } from "node:fs";
import { createServer, request, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { scratchFolder, writePng } from "../../core/test/mesh/shapes.ts";
import { addBatch, batch, cli, makeWorld, stage, tempDir } from "../../core/test/runner/support.ts";
import { Browser, findChromium } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const THUMBNAIL = "/thumb/crate/concept/r1/concept.png";
const TILE = "document.querySelector('.asset-tile img')";
const PICTURE = "document.querySelector('.asset-tile img')?.naturalWidth > 0";
const TEXT = "document.querySelector('main').textContent";

async function holdingBack(
  port: number,
  held: Set<string>,
  asked: string[],
  streams: Set<ServerResponse>,
): Promise<{ front: Server; base: string; release: (path: string) => void }> {
  const waiting: { path: string; answer: () => void }[] = [];
  const release = (path: string) => {
    held.delete(path);
    for (const each of waiting.filter((one) => one.path === path)) each.answer();
  };
  const front = createServer((req, res) => {
    const path = (req.url ?? "").replace(/^\/p\/demo/, "").split("?")[0] ?? "";
    asked.push(path);
    if (path === "/events") {
      streams.add(res);
      res.on("close", () => streams.delete(res));
    }
    const answer = () => {
      const headers = { ...req.headers, host: `127.0.0.1:${port}` };
      const onward = request({ port, host: "127.0.0.1", path: req.url, method: req.method, headers }, (given) => {
        res.writeHead(given.statusCode ?? 502, given.headers);
        given.pipe(res);
      });
      onward.on("error", () => res.destroy());
      res.on("close", () => onward.destroy());
      req.pipe(onward);
    };
    if (held.has(path)) waiting.push({ path, answer });
    else answer();
  });
  front.listen(0, "127.0.0.1");
  await once(front, "listening");
  return { front, release, base: `http://127.0.0.1:${(front.address() as AddressInfo).port}` };
}

describe("Assets draws its list from the board, without waiting for the other answers", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let server: ChildProcess;
  let front: Server;
  let page: string;
  let queued: string;
  let release: (path: string) => void;
  const held = new Set<string>();
  const streams = new Set<ServerResponse>();
  const asked: string[] = [];

  before(async () => {
    const world = makeWorld();
    const picture = writePng(scratchFolder(), "front", 48, 48, (x, y) => [x * 4, y * 4, 140, 255]);
    const crate = { id: "crate", kind: "prop", params: { concept: { copies: { "concept.png": picture } } } };
    for (const [name, asset] of [
      ["props-1", crate],
      ["props-2", { ...crate, id: "barrel" }],
    ] as const)
      addBatch(world, batch(world, name, [asset], [stage("concept", { gate: "owner" })]));
    assert.equal(cli(world, "run").code, 0);
    queued = join(world.store, "_pipeline", "queue", "props-2.json");
    renameSync(queued, `${queued}.aside`);
    const config = join(tempDir("first-picture"), "dashboard.json");
    writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", name: "Demo", store: world.store }] }));
    const dashboard = await startDashboard(["--config", config]);
    server = dashboard.server;
    const proxied = await holdingBack(dashboard.port, held, asked, streams);
    front = proxied.front;
    release = proxied.release;
    page = `${proxied.base}/p/demo/assets`;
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

  test("the first picture shows while the summary, the review and the findings are still awaited", async () => {
    for (const path of ["/api/summary", "/api/review", "/api/findings", "/events"]) held.add(path);
    await browser.open(page, PICTURE);
    assert.equal(await browser.evaluate<string>("document.querySelector('.switcher summary b')?.textContent"), "Demo");
  });

  test("a list or a filter that needs the review says it is loading, not that it is empty", async () => {
    for (const path of ["/api/review", "/events"]) held.add(path);
    await browser.open(`${page}?filter=waiting`, `${TEXT}.includes("Loading every asset")`);
    await browser.open(page, PICTURE);
    assert.equal(
      await browser.evaluate<string>("document.querySelector('#asset-search').placeholder"),
      "Search assets",
      "the count is not final before the review is there",
    );
    assert.match(
      await browser.evaluate<string>("document.querySelector('.asset-types [data-type=\"2d\"]').textContent"),
      /…$/,
    );
  });

  test("the summary and the live updates, which keep the server busy, are asked for after the pictures in view", async () => {
    await browser.open(page, PICTURE);
    const at = (path: string) => asked.findIndex((each) => each.startsWith(path));
    await browser.until(
      "performance.getEntriesByType('resource').some((r) => r.name.endsWith('/api/summary'))",
      "the summary",
    );
    assert.ok(at("/thumb/") >= 0 && at("/thumb/") < at("/api/summary"), asked.join(" "));
    assert.ok(!asked.includes("/events") || at("/api/summary") < at("/events"), asked.join(" "));
  });

  test("leaving before the live updates start and coming back opens one stream, not two", async () => {
    held.add(THUMBNAIL);
    await browser.open(page, TILE);
    await browser.evaluate("window.sameDocument = true");
    await browser.send("Page.navigate", { url: `${new URL(page).origin}/icon.svg` });
    await browser.until("location.pathname === '/icon.svg'", "the other document");
    await browser.evaluate("history.back()");
    await browser.until(`window.sameDocument && ${TILE}`, "the page from the back/forward cache");
    const summaryAsked = () => asked.includes("/api/summary");
    for (let waited = 0; !summaryAsked() && waited < 8000; waited += 100) await setTimeout(100);
    await setTimeout(1000);
    assert.equal(streams.size, 1);
  });

  test("an asset added while the page was starting shows without a reload", async () => {
    held.add(THUMBNAIL);
    await browser.open(page, TILE);
    renameSync(`${queued}.aside`, queued);
    assert.ok(!asked.includes("/api/summary"), "the summary is asked for after the change");
    await browser.until("document.querySelector('.asset-tile[data-asset=barrel]')", "the added asset", 12_000);
  });

  test("the list waits for the board, which says what is 2D and what is 3D", async () => {
    for (const path of ["/api/board", "/events"]) held.add(path);
    await browser.open(page, `${TEXT}.includes("Loading every asset")`);
    await setTimeout(500);
    assert.ok(asked.includes("/api/review"));
    assert.match(await browser.evaluate<string>(TEXT), /Loading every asset/);
  });

  test("Assets opened from the Style page, which has the board already, shows its list", async () => {
    await browser.open(
      page.replace("/assets", "/settings/style"),
      "document.querySelector('#side a[href$=\"/assets\"]')",
    );
    for (let waited = 0; !asked.includes("/api/board") && waited < 8000; waited += 100) await setTimeout(100);
    await setTimeout(500);
    await browser.evaluate("document.querySelector('#side a[href$=\"/assets\"]').click()");
    await browser.until(PICTURE, "the list");
  });

  test("the page to comment on an asset still waits for the summary, so its list is read once", async () => {
    for (const path of ["/api/summary", "/events"]) held.add(path);
    await browser.open(`${page}?filter=all&asset=crate`, "document.readyState === 'complete'");
    await setTimeout(1000);
    assert.ok(asked.includes("/api/summary"));
    assert.ok(!asked.includes("/api/review"), asked.join(" "));
  });

  test("another page opened before the summary is there says it is loading, not that something is missing", async () => {
    held.add("/api/summary");
    await browser.open(page, PICTURE);
    for (const place of ["/activity", "/settings"]) {
      await browser.evaluate(`document.querySelector('#side a[href$="${place}"]').click()`);
      await browser.until(`location.pathname.includes("${place}")`, place);
      assert.match(await browser.evaluate<string>(TEXT), /Loading…$/, place);
    }
  });

  test("a QA filter waits for the findings", async () => {
    for (const path of ["/api/findings", "/events"]) held.add(path);
    await browser.open(`${page}?qa=open`, `${TEXT}.includes("Loading every asset")`);
    await setTimeout(500);
    assert.match(await browser.evaluate<string>(TEXT), /Loading every asset/);
    release("/api/findings");
    await browser.until(`${TEXT}.includes("matches these filters")`, "the answer");
  });

  test("Filters opened before the review is there stays open when it arrives, and shows no false count", async () => {
    held.add("/api/review");
    const fold = "document.querySelector('.asset-more-filters')";
    await browser.open(page, PICTURE);
    await browser.evaluate(`${fold}.querySelector('summary').click()`);
    await browser.until(`${fold}.open`, "the open fold");
    assert.match(await browser.evaluate<string>("document.querySelector('[data-filter=status]').textContent"), /…$/);
    release("/api/review");
    await browser.until("/2D [0-9]/.test(document.querySelector('.asset-types').textContent)", "the review");
    assert.equal(await browser.evaluate<boolean>(`${fold}.open`), true);
  });
});
