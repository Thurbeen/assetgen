import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { addBatch, batch, cli, makeWorld, stage, tempDir, type World } from "../../core/test/runner/support.ts";
import { Browser, findChromium, markedPng, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const DESKTOP = VIEWPORTS.find((v) => v.name === "desktop") as Viewport;
const WAITING = 120;
const DECIDED_ELSEWHERE = 60;
const APPROVALS = 6;
const BETWEEN_APPROVALS_MS = 150;
const BETWEEN_OUTSIDE_DECISIONS_MS = 400;
const LONGER_THAN_A_LIVE_UPDATE_TAKES_MS = 8000;
const LONGEST_BLOCK_ALLOWED_MS = 300;
const NEXT_IMAGE_WITHIN_MS = 500;
const PICTURES_MADE_FOR_AN_APPROVAL = 3;
const name = (i: number) => `brass_key_${String(i + 1).padStart(3, "0")}`;
const SHOWN = "document.querySelector('.inbox-detail h2')?.textContent ?? ''";

type Motion = { stamps: number; longest: number; pictures: number; loadedAgain: number };

const WATCH = `(() => {
  const seen = { stamps: 0, longest: 0, pictures: 0, loadedAgain: 0 };
  const loaded = new WeakSet();
  const known = new WeakSet(document.querySelectorAll("img"));
  document.addEventListener("animationstart", (event) => {
    if (event.target.classList.contains("rv-stamp")) seen.stamps++;
  }, true);
  document.addEventListener("load", (event) => {
    if (!(event.target instanceof HTMLImageElement)) return;
    if (loaded.has(event.target)) seen.loadedAgain++;
    loaded.add(event.target);
  }, true);
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) seen.longest = Math.max(seen.longest, entry.duration);
  }).observe({ type: "longtask" });
  new MutationObserver((changes) => {
    for (const change of changes)
      for (const node of change.addedNodes)
        if (node instanceof Element)
          for (const picture of node.matches("img") ? [node] : node.querySelectorAll("img")) {
            if (known.has(picture)) continue;
            known.add(picture);
            seen.pictures++;
          }
  }).observe(document.body, { childList: true, subtree: true });
  window.motionSeen = seen;
})()`;

describe(`Approving one image after another with ${WAITING} waiting and live updates`, {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let world: World;
  let dashboard: { server: ChildProcess; base: string };
  let outside: NodeJS.Timeout;
  const assets = Array.from({ length: WAITING + DECIDED_ELSEWHERE }, (_, i) => name(i));
  const decisions = () => {
    const file = join(world.store, "_pipeline", "reviews.json");
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { entries: { asset: string }[] }).entries : [];
  };
  const decidedHere = assets.slice(0, WAITING);
  const elsewhere = assets.slice(WAITING);
  const stillWaiting = async () => {
    const inbox = (await (await fetch(`${dashboard.base}/p/demo/api/inbox`)).json()) as {
      groups: { items: { asset: string }[] }[];
    };
    return inbox.groups.flatMap(({ items }) => items).at(-1)?.asset;
  };
  const decideElsewhere = async (asset = elsewhere.pop()) => {
    if (!asset) return;
    const answer = await fetch(`${dashboard.base}/p/demo/api/stage-reviews`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: dashboard.base },
      body: JSON.stringify({ asset, round: "r1", stage: "final", decision: "approved" }),
    });
    assert.equal(answer.status, 200, await answer.text());
  };
  const waitingForThisPage = async () => {
    const waiting = await browser.evaluate<string[]>(
      "[...document.querySelectorAll('.inbox-item')].map((item) => item.dataset.asset)",
    );
    return waiting.filter((asset) => decidedHere.includes(asset));
  };
  const motion = () => browser.evaluate<Motion>("window.motionSeen");
  const watchFrom = async (view: string, ready: string) => {
    await browser.open(`${dashboard.base}/p/demo/review`, "document.querySelector('.rv-stage img, .rv-tile img')");
    await browser.evaluate(`localStorage.setItem("review-mode:demo", ${JSON.stringify(view)})`);
    await browser.open(`${dashboard.base}/p/demo/review`, ready);
    await browser.evaluate(WATCH);
  };

  before(async () => {
    world = makeWorld();
    const pictures = tempDir("review-motion-pictures");
    const small = join(pictures, "small.png");
    writeFileSync(small, markedPng(512, 512));
    const final = stage("final", { gate: "owner", params: { files: [], copies: { "final.png": small } } });
    assert.equal(addBatch(world, batch(world, "final-1", assets, [final])).code, 0);
    assert.equal(cli(world, "run").code, 0);
    const config = join(tempDir("dashboard-review-motion"), "dashboard.json");
    writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", name: "Demo", store: world.store }] }));
    dashboard = await startDashboard(["--config", config]);
    browser = await Browser.launch(chromium as string);
    await browser.viewport(DESKTOP);
    outside = setInterval(() => void decideElsewhere(), BETWEEN_OUTSIDE_DECISIONS_MS);
  });

  after(async () => {
    clearInterval(outside);
    await browser?.close();
    dashboard?.server.kill();
  });

  test("one by one, each approval plays the stamp once and never blocks the page", async () => {
    await watchFrom("one", "document.querySelector('.rv-stage img')?.complete");
    const start = await motion();
    const approved: string[] = [];
    let slowestNext = 0;
    for (let i = 0; i < APPROVALS; i++) {
      const shown = await browser.evaluate<string>(SHOWN);
      approved.push(shown);
      const pressed = Date.now();
      await browser.key("a");
      await browser.until(`(${SHOWN}) !== ${JSON.stringify(shown)}`, "the next image");
      slowestNext = Math.max(slowestNext, Date.now() - pressed);
      await new Promise((done) => setTimeout(done, BETWEEN_APPROVALS_MS));
    }
    const lastWritten = Date.now() + 30_000;
    while (!decisions().some((entry) => entry.asset === approved.at(-1)) && Date.now() < lastWritten)
      await new Promise((done) => setTimeout(done, 100));
    const seen = await motion();
    console.log(`MOTION one-by-one ${JSON.stringify({ ...seen, approvals: APPROVALS, slowestNext })}`);
    assert.equal(seen.stamps - start.stamps, APPROVALS, "the stamp plays once for each approval");
    assert.ok(slowestNext <= NEXT_IMAGE_WITHIN_MS, `the next image took ${slowestNext} ms to show`);
    assert.ok(
      seen.pictures - start.pictures <= APPROVALS * PICTURES_MADE_FOR_AN_APPROVAL,
      `${seen.pictures - start.pictures} pictures were made again for ${APPROVALS} approvals`,
    );
    assert.equal(seen.loadedAgain, 0, "no kept picture loads again");
    assert.equal(await browser.evaluate("document.querySelectorAll('.rv-stamp').length"), 0, "no stamp is left");
    assert.ok(
      seen.longest <= LONGEST_BLOCK_ALLOWED_MS,
      `the page was blocked for ${Math.round(seen.longest)} ms at a stretch`,
    );
    const written = decisions().map((entry) => entry.asset);
    for (const asset of approved)
      assert.equal(written.filter((entry) => entry === asset).length, 1, `${asset} is recorded once`);
  });

  test("a double click on Approve decides one image", async () => {
    await watchFrom("one", "document.querySelector('.rv-stage img')?.complete");
    const shown = await browser.evaluate<string>(SHOWN);
    const before = await waitingForThisPage();
    const point = await browser.evaluate<{ x: number; y: number }>(
      "(() => { const r = document.querySelector('[data-action=step-approve]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()",
    );
    for (const clickCount of [1, 2])
      for (const type of ["mousePressed", "mouseReleased"])
        await browser.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount });
    await browser.until(`(${SHOWN}) !== ${JSON.stringify(shown)}`, "the next image");
    assert.ok(before.includes(shown), `${shown} was waiting`);
    assert.deepEqual(
      await waitingForThisPage(),
      before.filter((asset) => asset !== shown),
    );
    await browser.key("z");
    await browser.until(`(${SHOWN}) === ${JSON.stringify(shown)}`, "the undo");
  });

  test("a live update between the press and the release of Approve keeps the click", async () => {
    await watchFrom("one", "document.querySelector('.rv-stage img')?.complete");
    const shown = await browser.evaluate<string>(SHOWN);
    const strip = () => browser.evaluate<number>("document.querySelectorAll('.inbox-item').length");
    const before = await strip();
    const point = await browser.evaluate<{ x: number; y: number }>(
      "(() => { window.pressed = document.querySelector('[data-action=step-approve]'); const r = window.pressed.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()",
    );
    const mouse = (type: string) =>
      browser.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
    await mouse("mouseMoved");
    await browser.evaluate("document.querySelector('.inbox-item').focus()");
    await mouse("mousePressed");
    await decideElsewhere(await stillWaiting());
    await new Promise((done) => setTimeout(done, LONGER_THAN_A_LIVE_UPDATE_TAKES_MS));
    assert.equal(await browser.evaluate("window.pressed.isConnected"), true, "the pressed button is still there");
    await mouse("mouseReleased");
    await browser.until(`(${SHOWN}) !== ${JSON.stringify(shown)}`, "the next image");
    await browser.until(
      `document.querySelectorAll('.inbox-item').length <= ${before - 2}`,
      "the update that waited for the release",
    );
    await browser.key("z");
    await browser.until(`(${SHOWN}) === ${JSON.stringify(shown)}`, "the undo");
  });

  test("a press that is cancelled lets the update that waited through", async () => {
    await watchFrom("one", "document.querySelector('.rv-stage img')?.complete");
    const strip = () => browser.evaluate<number>("document.querySelectorAll('.inbox-item').length");
    const point = await browser.evaluate<{ x: number; y: number }>(
      "(() => { const r = document.querySelector('[data-action=step-approve]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()",
    );
    await browser.send("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", clickCount: 1 });
    const before = await strip();
    await decideElsewhere(await stillWaiting());
    await new Promise((done) => setTimeout(done, LONGER_THAN_A_LIVE_UPDATE_TAKES_MS));
    await browser.evaluate("document.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true }))");
    await browser.until(`document.querySelectorAll('.inbox-item').length < ${before}`, "the update that waited");
    await browser.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: 2,
      y: 2,
      button: "left",
      clickCount: 1,
    });
  });

  test("with reduced motion an approval plays no stamp", async () => {
    await browser.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    await watchFrom("one", "document.querySelector('.rv-stage img')?.complete");
    const shown = await browser.evaluate<string>(SHOWN);
    await browser.key("a");
    await browser.until(`(${SHOWN}) !== ${JSON.stringify(shown)}`, "the next image");
    assert.equal((await motion()).stamps, 0);
    assert.equal(await browser.evaluate("document.querySelectorAll('.rv-stamp').length"), 0);
    await browser.send("Emulation.setEmulatedMedia", { features: [] });
  });

  test("a note being typed in Decided survives the live updates", async () => {
    await browser.open(
      `${dashboard.base}/p/demo/review?show=decided`,
      "document.querySelector('.rv-row [data-action=decided-redo]')",
    );
    await browser.clickAt(".rv-row [data-action=decided-redo]");
    await browser.until("document.activeElement instanceof HTMLTextAreaElement", "the note field");
    await browser.type("Thicker teeth");
    const rows = () => browser.evaluate<number>("document.querySelectorAll('.rv-row').length");
    const before = await rows();
    await decideElsewhere(await stillWaiting());
    await browser.until(
      `document.querySelectorAll('.rv-row').length > ${before}`,
      "a live update that redraws the list",
      30_000,
    );
    await browser.type(", please");
    assert.deepEqual(
      await browser.evaluate(
        "(() => { const field = document.activeElement; return { typing: field instanceof HTMLTextAreaElement, note: field.value, caret: field.selectionStart }; })()",
      ),
      { typing: true, note: "Thicker teeth, please", caret: 21 },
    );
  });

  test("a redo note being typed one by one survives the live updates", async () => {
    await watchFrom("one", "document.querySelector('.rv-stage img')?.complete");
    await browser.clickAt(".inbox-detail textarea");
    await browser.type("Rounder bow");
    const strip = () => browser.evaluate<number>("document.querySelectorAll('.inbox-item').length");
    const before = await strip();
    await browser.evaluate("document.querySelector('.inbox-item:last-child').dataset.asset").then((last) =>
      fetch(`${dashboard.base}/p/demo/api/stage-reviews`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: dashboard.base },
        body: JSON.stringify({ asset: last, round: "r1", stage: "final", decision: "approved" }),
      }),
    );
    await browser.until(
      `document.querySelectorAll('.inbox-item').length < ${before}`,
      "a live update that redraws the strip",
      30_000,
    );
    await browser.type(", please");
    assert.deepEqual(
      await browser.evaluate(
        "(() => { const field = document.activeElement; return { typing: field instanceof HTMLTextAreaElement, note: field.value }; })()",
      ),
      { typing: true, note: "Rounder bow, please" },
    );
  });

  test("in the grid, a bulk approval never blocks the page", async () => {
    await watchFrom("grid", "document.querySelector('.rv-tile img')");
    for (let i = 0; i < 3; i++) {
      const tiles = await browser.evaluate<string[]>(
        "[...document.querySelectorAll('.rv-tile')].slice(0, 4).map((tile) => tile.dataset.asset)",
      );
      await browser.clickAt(`.rv-tile[data-asset="${tiles[0]}"]`);
      await browser.clickAt(`.rv-tile[data-asset="${tiles[3]}"]`);
      await browser.key("a");
      await browser.until(`!document.querySelector('.rv-tile[data-asset="${tiles[0]}"]')`, "the tiles to leave");
      await new Promise((done) => setTimeout(done, BETWEEN_APPROVALS_MS));
    }
    await new Promise((done) => setTimeout(done, 7000));
    const seen = await motion();
    console.log(`MOTION grid ${JSON.stringify(seen)}`);
    assert.equal(seen.pictures, 0, "no picture is made again");
    assert.ok(
      seen.longest <= LONGEST_BLOCK_ALLOWED_MS,
      `the page was blocked for ${Math.round(seen.longest)} ms at a stretch`,
    );
  });
});
