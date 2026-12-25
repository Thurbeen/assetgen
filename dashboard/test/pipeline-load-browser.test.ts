import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { tempDir } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";
import { LARGE, largeStore } from "./large-store.ts";

const chromium = findChromium();
const DESKTOP = VIEWPORTS.find((v) => v.name === "desktop") as Viewport;
const SETTLED_ON_MAIN = join(import.meta.dirname, "pipeline-load-settled.json");
const PATIENCE_MS = 120_000;
const PANEL_PATIENCE_MS = 20_000;
const QUIET_MS = 1500;
const KIB = 1024;

const REPORTS_BEFORE_THE_TRACK = ["pipeline", "summary"];
const REPORTS_IN_A_LOAD = [...REPORTS_BEFORE_THE_TRACK, "workflow/graph?short"];
const MOST_REPORT_BYTES_BEFORE_THE_TRACK = 16 * KIB;
const MOST_REPORT_BYTES_IN_A_LOAD = 32 * KIB;

type Answer = { path: string; bytes: number; beforeTheTrack: boolean };
type Load = { answers: Answer[]; requests: number; requestsBeforeTheTrack: number; pictures: number };

const RECORDER = `
  window.answers = [];
  window.pending = 0;
  window.lastAnswer = 0;
  window.trackDrawnAfter = undefined;
  new PerformanceObserver(() => { window.lastAnswer = performance.now(); }).observe({ type: "resource" });
  const send = window.fetch;
  window.fetch = async (...args) => {
    const path = String(args[0]).split("/api/")[1];
    window.pending += 1;
    try {
      await window.beforeAsking?.(path ?? "");
      const res = await send(...args);
      const body = await res.clone().arrayBuffer();
      if (path) window.answers.push({ path, bytes: body.byteLength, beforeTheTrack: window.trackDrawnAfter === undefined });
      return res;
    } finally {
      window.pending -= 1;
      window.lastAnswer = performance.now();
    }
  };
  new MutationObserver(() => {
    if (window.trackDrawnAfter !== undefined || !document.querySelector(".station")) return;
    window.trackDrawnAfter = performance.getEntriesByType("resource").length;
  }).observe(document, { childList: true, subtree: true });
`;

const heldEvents = (update: string, duringTheLoad: boolean) => `
  window.EventSource = class extends EventTarget {
    constructor() { super(); window.live = this; if (${duringTheLoad}) setTimeout(() => this.update()); }
    update() { this.dispatchEvent(new MessageEvent("update", { data: ${JSON.stringify(update)} })); }
    close() {}
  };`;

const SETTLED = `window.trackDrawnAfter !== undefined && window.pending === 0 && performance.now() - window.lastAnswer > ${QUIET_MS} && [...document.querySelectorAll("main img")].every((image) => {
  const { left, top, width } = image.getBoundingClientRect();
  return image.complete || width === 0 || left > innerWidth || top > innerHeight;
})`;

const LOAD = `({
  answers: window.answers,
  requests: performance.getEntriesByType("resource").length,
  requestsBeforeTheTrack: window.trackDrawnAfter,
  pictures: performance.getEntriesByType("resource").filter(({ name }) => name.includes("/thumb/")).length,
})`;

const TEXT = `const text = (scope, selector) => scope.querySelector(selector)?.textContent.trim().replace(/\\s+/g, " ") ?? "";`;
const PICTURES = `const pictures = (scope) => [...(scope?.querySelectorAll(".pic") ?? [])].map((pic) => pic.title + " " + (pic.querySelector("img")?.getAttribute("src") ?? "no picture"));`;

const TRACK_PAGE = `(() => {
  ${TEXT} ${PICTURES}
  const panel = (name) => document.querySelector('[aria-label="' + name + '"].panel');
  const words = (name) => panel(name)?.textContent.trim().replace(/\\s+/g, " ") ?? "";
  return {
    crumb: text(document, ".place-crumb"),
    lead: text(document, ".place-lead"),
    tools: text(document, ".workflow-tools"),
    stations: [...document.querySelectorAll(".station")].map((station) => ({
      id: station.dataset.row,
      look: station.className,
      assets: Number(station.dataset.assets),
      title: station.querySelector(".stage-col").title,
      label: text(station, ".row-label"),
      meta: text(station, ".row-meta"),
      counts: [...station.querySelectorAll(".station-count")].map((count) => (count.dataset.state ?? "") + ": " + count.textContent.trim()),
      reason: text(station, ".row-reason"),
      pictures: pictures(station),
      more: text(station, ".more"),
    })),
    decision: words("Your next decision"),
    decisionPictures: pictures(panel("Your next decision")),
    finished: words("Finished"),
    finishedPictures: pictures(panel("Finished")),
    blocked: words("Blocked"),
  };
})()`;

const STAGE_PANEL = `(() => {
  ${TEXT} ${PICTURES}
  const panel = document.querySelector(".stage-panel");
  return {
    words: panel.textContent.trim().replace(/\\s+/g, " "),
    pictures: pictures(panel),
    links: [...panel.querySelectorAll("a")].map((link) => link.getAttribute("href")),
  };
})()`;

const STEP_GRAPH = `(() => ({
  nodes: [...document.querySelectorAll(".graph-node")].map((node) => node.getAttribute("aria-label") + " " + node.getAttribute("transform")),
  edges: [...document.querySelectorAll(".graph-edge")].map((edge) => edge.dataset.edge),
}))()`;

const STEP_PANEL = `(() => {
  ${TEXT}
  const panel = document.querySelector(".graph-panel");
  const rows = [...panel.querySelectorAll(".lane-assets > li")];
  return {
    heading: text(panel, "h2"),
    assets: rows.length,
    first: rows.slice(0, 3).map((row) => row.textContent.trim().replace(/\\s+/g, " ")),
    last: rows.at(-1).textContent.trim().replace(/\\s+/g, " "),
    actions: panel.querySelectorAll('[data-action="step-approve"]').length,
    links: [...panel.querySelectorAll(".graph-links a")].map((link) => link.getAttribute("href")),
  };
})()`;

const BOXES = `[...document.querySelectorAll(".station, .next-decision, .pipeline-side .panel, .place-lead, .workflow-tools")].map((element) => {
  const { x, y, width, height } = element.getBoundingClientRect();
  return { what: element.id || element.getAttribute("aria-label") || element.className, x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
})`;

type Box = { what: string; x: number; y: number; width: number; height: number };
const WEB_FONTS = "*.woff2";

const repeated = (paths: string[]) => paths.filter((path, at) => paths.indexOf(path) !== at);
const total = (answers: Answer[]) => answers.reduce((sum, { bytes }) => sum + bytes, 0);

describe("one load of the Pipeline page on a large store", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let server: ChildProcess;
  let page: string;
  let update: string;
  let scripts: string[] = [];

  const onEveryPage = async (source: string) => {
    const { identifier } = await browser.send("Page.addScriptToEvaluateOnNewDocument", { source });
    scripts.push(identifier as string);
  };
  const settle = () => browser.until(SETTLED, "the page to settle", PATIENCE_MS);
  const load = async (address = page): Promise<Load> => {
    await browser.send("Page.navigate", { url: address });
    await browser.until("document.querySelector('.station')", "the track", PATIENCE_MS);
    await settle();
    return browser.evaluate<Load>(LOAD);
  };

  async function firstUpdate(base: string) {
    const stream = await fetch(`${base}/p/demo/events`);
    let received = "";
    for await (const chunk of stream.body ?? []) {
      received += Buffer.from(chunk).toString("utf8");
      if (received.includes("\n\n")) break;
    }
    return received.slice(received.indexOf("data: ") + "data: ".length, received.indexOf("\n\n"));
  }

  before(async () => {
    const { world, jobs } = await largeStore();
    assert.ok(LARGE.assets >= 560 && LARGE.batches === 22 && jobs > 560, JSON.stringify({ ...LARGE, jobs }));
    const config = join(tempDir("dashboard-pipeline-load"), "dashboard.json");
    writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", name: "Demo", store: world.store }] }));
    const dashboard = await startDashboard(["--config", config]);
    server = dashboard.server;
    page = `${dashboard.base}/p/demo/pipeline`;
    update = await firstUpdate(dashboard.base);
    browser = await Browser.launch(chromium as string);
    await browser.viewport(DESKTOP);
  });

  afterEach(async () => {
    await browser.evaluate("localStorage.clear()");
    for (const identifier of scripts) await browser.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    scripts = [];
  });

  after(async () => {
    await browser?.close();
    server?.kill();
  });

  test("the track waits for the small reports alone, and the whole load is small", async (t) => {
    await onEveryPage(RECORDER);
    const { answers, requests, requestsBeforeTheTrack, pictures } = await load();
    const early = answers.filter(({ beforeTheTrack }) => beforeTheTrack);
    t.diagnostic(
      JSON.stringify({
        requestsBeforeTheTrack,
        requests,
        pictures,
        bytesBeforeTheTrack: total(early),
        bytes: total(answers),
        answers: answers.map(({ path, bytes }) => `${path} ${bytes}`),
      }),
    );
    assert.deepEqual(early.map(({ path }) => path).sort(), REPORTS_BEFORE_THE_TRACK);
    assert.ok(total(early) <= MOST_REPORT_BYTES_BEFORE_THE_TRACK, `${total(early)} bytes before the track`);
    assert.ok(total(answers) <= MOST_REPORT_BYTES_IN_A_LOAD, `${total(answers)} bytes in the load`);
    assert.deepEqual(answers.map(({ path }) => path).sort(), REPORTS_IN_A_LOAD);
  });

  for (const [when, duringTheLoad] of [
    ["during the load", true],
    ["right after the first draw", false],
  ] as const)
    test(`a live update ${when} starts no second copy of a report, and none fetches every step`, async () => {
      await onEveryPage(RECORDER);
      await onEveryPage(heldEvents(update, duringTheLoad));
      await browser.send("Page.navigate", { url: page });
      await browser.until("document.querySelector('.station')", "the track", PATIENCE_MS);
      if (!duringTheLoad) await browser.evaluate("window.live.update()");
      await settle();
      const paths = (await browser.evaluate<Load>(LOAD)).answers.map(({ path }) => path);
      assert.deepEqual(repeated(paths), []);
      assert.ok(!paths.includes("steps"), paths.join(", "));
    });

  test("the settled page, its panels and its step graph are what main draws", async () => {
    await onEveryPage(RECORDER);
    await load();
    const track = await browser.evaluate<object>(TRACK_PAGE);
    await browser.evaluate(`document.querySelector('[data-row="batch-b"] [data-action="stage-pick"]').click()`);
    await settle();
    const stagePanel = await browser.evaluate<object>(STAGE_PANEL);
    await browser.evaluate(`document.querySelector('[data-action="workflow-steps"]').click()`);
    await settle();
    const graph = await browser.evaluate<object>(STEP_GRAPH);
    const panels: Record<string, object> = {};
    for (const node of ["gate-2", "views"]) {
      await browser.evaluate(
        `document.querySelector('.graph-node[data-node="${node}"]').dispatchEvent(new MouseEvent("click", { bubbles: true }))`,
      );
      await browser.until(
        `document.querySelector('[data-panel="${node}"] .lane-assets')`,
        `the panel of ${node}`,
        PATIENCE_MS,
      );
      await browser.evaluate("new Promise((drawn) => setTimeout(drawn, 100))");
      await settle();
      panels[node] = await browser.evaluate<object>(STEP_PANEL);
    }
    const steps = (await browser.evaluate<Load>(LOAD)).answers.filter(({ path }) => path.startsWith("steps"));
    await browser.evaluate("localStorage.clear()");
    const drawn = { track, stagePanel, graph, panels };
    assert.deepEqual(drawn, JSON.parse(readFileSync(SETTLED_ON_MAIN, "utf8")));
    assert.deepEqual(
      steps.map(({ path }) => path),
      ["steps?state=waiting-for-you&stage=cutout"],
    );
  });

  const pathsAsked = async () => (await browser.evaluate<Load>(LOAD)).answers.map(({ path }) => path);
  const click = (selector: string) =>
    browser.evaluate(
      `document.querySelector(${JSON.stringify(selector)}).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))`,
    );
  const showSteps = async () => {
    await click('[data-action="workflow-steps"]');
    await browser.until("document.querySelector('.graph-node')", "the step graph", PANEL_PATIENCE_MS);
  };
  const holdOnce = (start: string) =>
    browser.evaluate(`{
      const held = new Promise((release) => { window.release = release; });
      window.beforeAsking = (path) => {
        if (window.isHeld || !path.startsWith(${JSON.stringify(start)})) return;
        window.isHeld = true;
        return held;
      };
    }`);

  for (const [answer, start] of [
    ["a step's list", "workflow/graph?node="],
    ["the steps of a gate", "steps?"],
  ] as const)
    test(`${answer} arriving after the page was left does not cut the Review page's report`, async () => {
      await onEveryPage(RECORDER);
      await load();
      await showSteps();
      await holdOnce(start);
      await click('.graph-node[data-node="gate-2"]');
      await browser.until("window.isHeld", "the held answer", PANEL_PATIENCE_MS);
      await click('a[href$="/p/demo/review"]');
      await browser.until(
        "document.querySelector('.grid-tile, [data-action=\"grid-tile\"]')",
        "the Review page",
        PANEL_PATIENCE_MS,
      );
      await click('[data-action="review-mode"]');
      const decides = `document.querySelector('main [data-action="step-pick"], main [data-action="step-approve"]')`;
      await browser.until(decides, "a decision on the Review page", PANEL_PATIENCE_MS);
      await browser.evaluate("window.release()");
      await settle();
      assert.equal(await browser.evaluate(`${decides} !== null`), true);
    });

  test("a step whose list could not be read is asked for again, also when an earlier step answers after it", async () => {
    await onEveryPage(RECORDER);
    await onEveryPage(heldEvents(update, false));
    await load();
    await showSteps();
    await click('.graph-node[data-node="gate-2"]');
    await settle();
    await holdOnce("workflow/graph?node=gate-2");
    const { summary, ...rest } = JSON.parse(update);
    const changed = JSON.stringify({ ...rest, summary: { ...summary, workflowDigest: "changed" } });
    await browser.evaluate(
      `window.live.dispatchEvent(new MessageEvent("update", { data: ${JSON.stringify(changed)} }))`,
    );
    await browser.until("window.isHeld", "the held answer", PANEL_PATIENCE_MS);
    await browser.evaluate(`window.beforeAsking = () => {
      window.beforeAsking = undefined;
      window.hasFailed = true;
      throw new TypeError("no network");
    }`);
    await click('.graph-node[data-node="views"]');
    await browser.until("window.hasFailed", "the failed read", PANEL_PATIENCE_MS);
    await browser.evaluate("window.release()");
    await browser.until(
      `document.querySelector('[data-panel="views"] .lane-assets')`,
      "the list of the open step",
      PANEL_PATIENCE_MS,
    );
  });

  test("showing the steps again reads the open step again", async () => {
    await onEveryPage(RECORDER);
    await load();
    await showSteps();
    await click('.graph-node[data-node="gate-2"]');
    await settle();
    await click('[data-action="workflow-simple"]');
    await showSteps();
    await settle();
    const reads = (await pathsAsked()).filter((path) => path === "workflow/graph?node=gate-2");
    assert.equal(reads.length, 2);
  });

  test("a step that left the graph is closed and not asked for again", async () => {
    await onEveryPage(RECORDER);
    await onEveryPage(heldEvents(update, false));
    await load();
    await showSteps();
    await click('.graph-node[data-node="gate-2"]');
    await settle();
    const { summary, ...rest } = JSON.parse(update);
    const changed = JSON.stringify({ ...rest, summary: { ...summary, workflowDigest: "changed" } });
    await browser.evaluate(`{
      const send = window.fetch;
      window.fetch = async (...args) => {
        const res = await send(...args);
        if (!String(args[0]).endsWith("?short")) return res;
        const graph = await res.json();
        return Response.json({ ...graph, nodes: graph.nodes.filter(({ id }) => id !== "gate-2") });
      };
      window.answers = [];
      window.live.dispatchEvent(new MessageEvent("update", { data: ${JSON.stringify(changed)} }));
    }`);
    await browser.until("window.answers.length > 0", "the graph read again", PANEL_PATIENCE_MS);
    await settle();
    assert.deepEqual(await pathsAsked(), ["workflow/graph?short"]);
    assert.equal(await browser.evaluate("document.querySelector('.graph-panel') === null"), true);
  });

  test("the panel of a stage keeps its own list when an earlier stage's answer arrives last", async () => {
    await onEveryPage(RECORDER);
    await load();
    await holdOnce("workflow/graph?row=batch-a");
    await click('[data-row="batch-a"] [data-action="stage-pick"]');
    await browser.until("window.isHeld", "the held answer", PANEL_PATIENCE_MS);
    await click('[data-row="batch-b"] [data-action="stage-pick"]');
    const seeAll = "document.querySelector('.stage-panel .stage-here a.btn')?.getAttribute('href')";
    await browser.until(seeAll, "the list of batch-b", PANEL_PATIENCE_MS);
    const list = await browser.evaluate<string>(seeAll);
    await browser.evaluate("window.release()");
    await settle();
    assert.equal(await browser.evaluate<string>(seeAll), list);
  });

  test("a new picture is read again when the first read of it fails", async () => {
    await onEveryPage(RECORDER);
    await onEveryPage(heldEvents(update, true));
    await load();
    const report = JSON.parse(update);
    const latest = JSON.stringify({
      ...report,
      monitor: {
        ...report.monitor,
        latest: [...report.monitor.latest, { asset: "amber-bench-242", file: "concept.png", at: 1 }],
      },
    });
    await browser.evaluate(`{
      window.beforeAsking = () => {
        window.beforeAsking = undefined;
        window.hasFailed = true;
        throw new TypeError("no network");
      };
      window.answers = [];
      window.live.dispatchEvent(new MessageEvent("update", { data: ${JSON.stringify(latest)} }));
    }`);
    await browser.until("window.hasFailed", "the failed read", PANEL_PATIENCE_MS);
    await browser.until(
      "window.answers.some(({ path }) => path === 'workflow/graph?short')",
      "the second read",
      15_000,
    );
  });

  test("no report that arrives moves anything between the first draw of the track and the settled page", async () => {
    await browser.send("Network.enable");
    await browser.send("Network.setBlockedURLs", { urls: [WEB_FONTS] });
    try {
      await onEveryPage(RECORDER);
      await onEveryPage(`new MutationObserver(() => {
        if (window.firstBoxes || !document.querySelector(".station")) return;
        window.firstWords = document.querySelector("main").innerText;
        window.firstBoxes = ${BOXES};
      }).observe(document, { childList: true, subtree: true });`);
      await load();
      const first = await browser.evaluate<Box[]>("window.firstBoxes");
      assert.ok(first.some(({ what }) => what === "stage-batch-a"));
      assert.deepEqual(await browser.evaluate<Box[]>(BOXES), first);
      assert.doesNotMatch(await browser.evaluate<string>("window.firstWords"), /Loading/);
    } finally {
      await browser.send("Network.setBlockedURLs", { urls: [] });
    }
  });
});
