import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { addBatch, batch, cli, makeWorld, stage, tempDir } from "../../core/test/runner/support.ts";
import { Browser, findChromium, markedPng, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const DESKTOP = VIEWPORTS.find((v) => v.name === "desktop") as Viewport;
const PHONES = VIEWPORTS.filter((v) => v.name.startsWith("phone"));
const ICONS = Array.from({ length: 40 }, (_, i) => `lamp_icon_${String(i + 1).padStart(2, "0")}`);
const POSTERS = ["harbour_poster", "meadow_poster", "orchard_poster"];
const PAINTINGS = ["barn_view", "mill_view"];
const CHECKED = ["cart_sheet", "sled_sheet"];
const HOLD_MS = 6000;
const HOLD_MARGIN_MS = 1000;
const STORED_WITHIN_MS = 5000;

const GRID = "document.querySelector('.rv-tile img')";
const ONE = "document.querySelector('.inbox-detail [data-action=step-approve]')";
const HELD = "document.querySelector('[data-held]')";
const DIALOG = "document.querySelector('dialog[open]')";
const NOTE = "document.getElementById('grid-note')";
const tile = (asset: string) => `.rv-tile[data-asset="${asset}"]`;
const button = (action: string) => `[data-action="${action}"]`;

type Entry = { asset: string; round: string; stage: string; decision: string; comment: string; by: string };

const CORAL_BUTTONS = `(() => {
  const probe = document.createElement("i");
  probe.style.color = "var(--coral)";
  document.body.append(probe);
  const coral = getComputedStyle(probe).color;
  probe.remove();
  return [...document.querySelectorAll("button, a")].filter((b) => b.getBoundingClientRect().width > 1 && getComputedStyle(b).backgroundColor === coral).map((b) => b.dataset.action ?? b.textContent);
})()`;

describe("Review decides many images at once in a grid", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let world: ReturnType<typeof makeWorld>;
  let picture: (name: string, width: number, height: number) => string;
  let drawn: (name: string, file: string) => ReturnType<typeof stage>;
  let dashboard: { server: ChildProcess; base: string };
  const page = (path: string) => `${dashboard.base}/p/demo${path}`;
  const open = (path = "/review", ready = GRID) => browser.open(page(path), ready);
  const entries = (): Entry[] => {
    const file = join(world.store, "_pipeline", "reviews.json");
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { entries: Entry[] }).entries : [];
  };
  const recorded = (assets: string[]) => entries().filter(({ asset }) => assets.includes(asset));
  const untilRecorded = async (assets: string[], timeoutMs = STORED_WITHIN_MS) => {
    const deadline = Date.now() + timeoutMs;
    while (recorded(assets).length < assets.length && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 50));
    return recorded(assets);
  };
  const tiles = () =>
    browser.evaluate<string[]>("[...document.querySelectorAll('.rv-tile')].map((t) => t.dataset.asset)");
  const selected = () =>
    browser.evaluate<string[]>(
      `[...document.querySelectorAll('.rv-tile[aria-pressed="true"]')].map((t) => t.dataset.asset)`,
    );
  const text = (selector: string) =>
    browser.evaluate<string>(
      `document.querySelector(${JSON.stringify(selector)})?.textContent.replace(/\\s+/g, " ").trim() ?? ""`,
    );
  const pick = async (count: number) => {
    const assets = (await tiles()).slice(0, count);
    for (const asset of assets) await browser.clickAt(tile(asset));
    assert.deepEqual(await selected(), assets);
    return assets;
  };
  const breakPosts = (answer: string) =>
    browser.evaluate(`(() => {
      window.realFetch ??= window.fetch;
      window.sent = [];
      window.fetch = (url, options) => {
        if (options?.method !== "POST" || !String(url).endsWith("/stage-reviews/bulk")) return window.realFetch(url, options);
        window.sent.push(options.body);
        return ${answer};
      };
    })()`);

  before(async () => {
    world = makeWorld();
    const pictures = tempDir("review-grid-pictures");
    picture = (name: string, width: number, height: number) => {
      const file = join(pictures, `${name}.png`);
      writeFileSync(file, markedPng(width, height));
      return file;
    };
    drawn = (name: string, file: string) =>
      stage(name, { gate: "owner", params: { files: [], copies: { [`${name}.png`]: file } } });
    const icon = picture("icon", 512, 512);
    const poster = picture("poster", 513, 256);
    assert.equal(addBatch(world, batch(world, "icons-1", ICONS, [drawn("concept", icon)])).code, 0);
    assert.equal(addBatch(world, batch(world, "posters-1", POSTERS, [drawn("final", poster)])).code, 0);
    const checked = stage("sheet", { gate: "qa", params: { files: [], copies: { "sheet.png": icon } } });
    assert.equal(addBatch(world, batch(world, "sheets-1", CHECKED, [checked])).code, 0);
    assert.equal(cli(world, "run").code, 0);
    const config = join(tempDir("dashboard-review-grid"), "dashboard.json");
    writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", name: "Demo", store: world.store }] }));
    dashboard = await startDashboard(["--config", config]);
    browser = await Browser.launch(chromium as string);
  });

  beforeEach(async () => {
    await browser.viewport(DESKTOP);
    await browser.open(page("/manifest.webmanifest"), "true");
    await browser.evaluate("localStorage.clear()");
  });

  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  test("images of 512 px or less open in the grid, a wider one opens one by one", async () => {
    await open();
    assert.equal((await tiles()).length, ICONS.length);
    assert.match(await text(".rv-counts"), new RegExp(`: 0 decided, ${ICONS.length} waiting for you, 0 failed$`));
    await browser.evaluate(
      `[...document.querySelectorAll('[data-gate-tab]')].find((b) => b.querySelector("em").textContent === "3").click()`,
    );
    await browser.until(ONE, "the posters one by one");
    assert.equal(await browser.evaluate("document.querySelectorAll('.rv-tile').length"), 0);
  });

  test("the switch and G change the view, and the browser remembers it", async () => {
    await open();
    assert.equal(await text(`${button("review-mode")}[aria-pressed="true"]`), "Grid");
    await browser.key("g");
    await browser.until(ONE, "one by one after G");
    await open("/review", ONE);
    assert.equal(await text(`${button("review-mode")}[aria-pressed="true"]`), "One by one");
    await browser.clickAt(`${button("review-mode")}[data-mode="grid"]`);
    await browser.until(GRID, "the grid from the switch");
    await open();
  });

  test("a tile shows its picture large, at in-game size and with its name, from lazy thumbnails", async () => {
    await open();
    const first = tile(ICONS[0] as string);
    await browser.until(
      `[...document.querySelectorAll(${JSON.stringify(`${first} img`)})].every((i) => i.complete && i.naturalWidth > 0)`,
      "its pictures",
    );
    const shown = () =>
      browser.evaluate<{ widths: number[]; lazy: boolean; thumbs: boolean; name: string; pressed: string }>(`(() => {
        const images = [...document.querySelectorAll(${JSON.stringify(`${first} img`)})];
        return {
          widths: images.map((i) => i.getBoundingClientRect().width),
          lazy: images.every((i) => i.loading === "lazy"),
          thumbs: images.every((i) => i.getAttribute("src").includes("/thumb/")),
          name: document.querySelector(${JSON.stringify(`${first} .rv-tile-name`)}).textContent.trim(),
          pressed: document.querySelector('[data-action=review-size][aria-pressed="true"]').dataset.size,
        };
      })()`);
    const at64 = await shown();
    assert.ok((at64.widths[0] as number) > 120, JSON.stringify(at64));
    assert.deepEqual([at64.widths[1], at64.pressed, at64.lazy, at64.thumbs], [64, "64", true, true]);
    assert.equal(at64.name, ICONS[0]);
    for (const size of [48, 96]) {
      await browser.clickAt(`${button("review-size")}[data-size="${size}"]`);
      assert.equal((await shown()).widths[1], size);
    }
    await open();
    assert.equal((await shown()).widths[1], 96, "the size is remembered");
  });

  const ON_A_NEW_CONNECTION = { headers: { connection: "close" } };
  const listOf = async (asset: string) => {
    const { groups } = (await (await fetch(page("/api/inbox"), ON_A_NEW_CONNECTION)).json()) as {
      groups: { label: string; items: { asset: string }[] }[];
    };
    const label = groups.find(({ items }) => items.some((item) => item.asset === asset))?.label ?? "";
    return `/review?${new URLSearchParams({ list: label })}`;
  };

  test("the grid passes QA for a list that waits for QA", async () => {
    await open(await listOf(CHECKED[0] as string));
    assert.deepEqual(await pick(2), CHECKED);
    await browser.key("a");
    const written = await untilRecorded(CHECKED, HOLD_MS + STORED_WITHIN_MS);
    assert.deepEqual(
      written.map(({ decision }) => decision),
      ["qa-passed", "qa-passed"],
    );
  });

  test("only the page may send many decisions at once", async () => {
    const answer = await fetch(page("/api/stage-reviews/bulk"), {
      method: "POST",
      headers: { "content-type": "application/json", "x-thurcast-task": "lamp-builder" },
      body: JSON.stringify({
        groups: [{ decision: "redo", round: "r1", stage: "concept", assets: ICONS }],
        comment: "x",
      }),
    });
    assert.equal(answer.status, 403);
    assert.deepEqual(recorded(ICONS), []);
  });

  test("the selection survives a decision made elsewhere, with every tile in place", async () => {
    await open();
    await browser.evaluate("document.querySelectorAll('.rv-tile').forEach((t) => { t.kept = true; })");
    const assets = await pick(2);
    const elsewhere = (await tiles()).at(-1) as string;
    const answer = await fetch(page("/api/stage-reviews"), {
      method: "POST",
      headers: { "content-type": "application/json", origin: dashboard.base },
      body: JSON.stringify({ asset: elsewhere, round: "r1", stage: "concept", decision: "approved" }),
    });
    assert.equal(answer.status, 200);
    await browser.until(`!document.querySelector(${JSON.stringify(tile(elsewhere))})`, "the live update", 15_000);
    assert.deepEqual(await selected(), assets);
    assert.equal(await browser.evaluate("[...document.querySelectorAll('.rv-tile')].every((t) => t.kept)"), true);
  });

  test("selecting and resizing keep every tile in place", async () => {
    await open();
    await browser.evaluate("document.querySelectorAll('.rv-tile').forEach((t) => { t.kept = true; })");
    await pick(2);
    await browser.clickAt(`${button("review-size")}[data-size="48"]`);
    assert.equal(await browser.evaluate("[...document.querySelectorAll('.rv-tile')].every((t) => t.kept)"), true);
    assert.equal((await selected()).length, 2);
  });

  test("a click, a Shift-click, Select all and Escape change the selection", async () => {
    await open();
    assert.equal(await text(".rv-picked"), "0 selected");
    assert.equal(await browser.evaluate("document.querySelector('[data-action=grid-approve]').disabled"), true);
    assert.deepEqual(await browser.evaluate(CORAL_BUTTONS), ["grid-approve"]);
    const [first, , third] = ICONS as [string, string, string];
    await browser.clickAt(tile(first));
    await browser.evaluate(
      `document.querySelector(${JSON.stringify(tile(third))}).dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }))`,
    );
    assert.deepEqual(await selected(), ICONS.slice(0, 3));
    assert.equal(await text(".rv-picked"), "3 selected");
    assert.equal(await text(button("grid-approve")), "Approve 3");
    assert.equal(await text(button("grid-redo")), "Ask for a redo of 3");
    await browser.clickAt(tile(first));
    assert.deepEqual(await selected(), ICONS.slice(1, 3));
    const all = await tiles();
    assert.equal(await text(button("grid-all")), `Select all ${all.length}`);
    await browser.clickAt(button("grid-all"));
    assert.deepEqual(await selected(), all);
    assert.deepEqual(await browser.evaluate(CORAL_BUTTONS), ["grid-approve"]);
    await browser.key("Escape");
    assert.deepEqual(await selected(), []);
  });

  test("Enter or a double-click opens an image one by one, and G goes back to the grid", async () => {
    const heading = "document.querySelector('.inbox-detail h2')?.textContent";
    await open();
    const [first, second] = ICONS as [string, string];
    await browser.evaluate(`document.querySelector(${JSON.stringify(tile(second))}).focus()`);
    await browser.key("Enter");
    await browser.until(`${heading} === ${JSON.stringify(second)}`, "the image after Enter");
    await browser.key("g");
    await browser.until(GRID, "the grid");
    await browser.evaluate(
      `document.querySelector(${JSON.stringify(tile(first))}).dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))`,
    );
    await browser.until(`${heading} === ${JSON.stringify(first)}`, "the image after a double-click");
  });

  test("a bulk approval waits 6 seconds with Undo, then it is written", async () => {
    await open();
    const undone = await pick(3);
    await browser.key("a");
    await browser.until(HELD, "the bar");
    assert.match(await text("[data-held]"), /^Approved 3 images.*Undo/);
    assert.ok(!(await tiles()).some((asset) => undone.includes(asset)), "they leave at once");
    await browser.key("z");
    await browser.until(`!${HELD}`, "the bar to close");
    assert.deepEqual(await selected(), undone);
    assert.deepEqual((await tiles()).slice(0, 3), undone);
    await new Promise((r) => setTimeout(r, HOLD_MS + HOLD_MARGIN_MS));
    assert.deepEqual(recorded(undone), [], "an undone decision is never written");

    const held = Date.now();
    await browser.key("a");
    await browser.until(HELD, "the bar again");
    await new Promise((r) => setTimeout(r, HOLD_MS - 2 * HOLD_MARGIN_MS));
    assert.deepEqual(recorded(undone), [], "nothing is written during the hold");
    const written = await untilRecorded(undone);
    assert.ok(Date.now() - held >= HOLD_MS - HOLD_MARGIN_MS / 2);
    assert.deepEqual(
      written.map(({ asset, decision, by }) => [asset, decision, by]),
      undone.map((asset) => [asset, "approved", "owner"]),
    );
    assert.equal(await browser.evaluate(HELD), null);
  });

  test("the next decision writes the held one at once", async () => {
    await open();
    const first = await pick(2);
    await browser.key("a");
    await browser.until(HELD, "the bar");
    const next = await pick(1);
    await browser.key("a");
    assert.equal((await untilRecorded(first, HOLD_MS / 2)).length, 2);
    assert.deepEqual(recorded(next), []);
    await browser.key("z");
    await browser.until(
      `document.querySelector(${JSON.stringify(tile(next[0] as string))})`,
      "only the last is undone",
    );
  });

  test("a bulk redo asks for one note and confirms one summed estimate before anything is sent", async () => {
    await open();
    const assets = await pick(3);
    await breakPosts("window.realFetch(url, options)");
    await browser.key("r");
    await browser.until(`document.activeElement === ${NOTE}`, "the note with the cursor in it");
    assert.equal(await browser.evaluate("document.querySelector('.toast.error')"), null);
    await browser.type("Draw a thicker outline");
    await browser.clickAt(button("grid-redo"));
    await browser.until(DIALOG, "the confirmation");
    assert.match(await text("dialog[open] h3"), /3 images/);
    assert.equal(await browser.evaluate("document.querySelectorAll('dialog[open] [data-estimate]').length"), 1);
    assert.match(await text("dialog[open] [data-estimate]"), /local GPU · about .* · \$0\.00/);
    await browser.evaluate(`new Promise((answered) => {
      const dialog = document.querySelector("dialog[open]");
      dialog.addEventListener("close", () => setTimeout(answered));
      dialog.querySelector('button[value="cancel"]').click();
    })`);
    assert.equal(await browser.evaluate(HELD), null);
    assert.deepEqual(await selected(), assets, "cancel keeps the selection");
    await browser.clickAt(button("grid-redo"));
    await browser.confirm("the redo");
    await browser.until(HELD, "the bar");
    assert.match(await text("[data-held]"), /3 images/);
    assert.deepEqual(await browser.evaluate("window.sent"), []);
    const written = await untilRecorded(assets, HOLD_MS + STORED_WITHIN_MS);
    assert.deepEqual(
      written.map(({ asset, decision, comment, by }) => [asset, decision, comment, by]),
      assets.map((asset) => [asset, "redo", "Draw a thicker outline", "owner"]),
    );
    assert.equal(await browser.evaluate("window.sent.length"), 1);
  });

  test("one by one, a decision waits with Undo too", async () => {
    const heading = "document.querySelector('.inbox-detail h2')?.textContent";
    await open();
    const asset = (await tiles())[0] as string;
    await open(`/review?asset=${asset}`, ONE);
    await browser.key("a");
    await browser.until(`${HELD} && ${heading} !== ${JSON.stringify(asset)}`, "the next image");
    assert.match(await text("[data-held]"), new RegExp(`^Approved ${asset}.*Undo`));
    await browser.key("z");
    await browser.until(`${heading} === ${JSON.stringify(asset)}`, "the image to come back");
    assert.deepEqual(recorded([asset]), []);
    await browser.key("a");
    await browser.until(`${heading} !== ${JSON.stringify(asset)}`, "the next image again");
    assert.equal((await untilRecorded([asset], HOLD_MS + STORED_WITHIN_MS))[0]?.decision, "approved");
  });

  const NOTE_ONE = "document.querySelector('.inbox-detail textarea')";

  test("a redo note being typed keeps the cursor when the held decision is written", async () => {
    await open();
    const [first, second] = await tiles();
    await open(`/review?asset=${first}`, ONE);
    await browser.key("a");
    await browser.until(
      `document.querySelector('.inbox-detail h2')?.textContent === ${JSON.stringify(second)}`,
      "the next image",
    );
    await browser.key("r");
    await browser.until(`document.activeElement === ${NOTE_ONE}`, "the note");
    await browser.type("Draw ");
    await browser.decisionWritten();
    await browser.key("a");
    assert.equal(await browser.evaluate(HELD), null, "a letter of the note is not a shortcut");
    assert.equal(await browser.evaluate(`document.activeElement === ${NOTE_ONE}`), true);
    assert.equal(await browser.evaluate(`${NOTE_ONE}.value`), "Draw a");
  });

  test("one by one, a redo is held and undone with its note, then written", async () => {
    const heading = "document.querySelector('.inbox-detail h2')?.textContent";
    await open();
    const asset = (await tiles())[0] as string;
    await open(`/review?asset=${asset}`, ONE);
    await browser.clickAt(button("step-redo"));
    await browser.until(`document.activeElement === ${NOTE_ONE}`, "the note, not an error");
    assert.equal(await browser.evaluate("document.querySelector('.toast.error')"), null);
    await browser.type("Make it rounder");
    await browser.clickAt(button("step-redo"));
    await browser.confirm("the redo");
    await browser.until(`${HELD} && ${heading} !== ${JSON.stringify(asset)}`, "the next image");
    await browser.key("z");
    await browser.until(`${heading} === ${JSON.stringify(asset)}`, "the image to come back");
    assert.equal(await browser.evaluate(`${NOTE_ONE}.value`), "Make it rounder");
    await browser.clickAt(button("step-redo"));
    await browser.confirm("the redo again");
    const [written] = await untilRecorded([asset], HOLD_MS + STORED_WITHIN_MS);
    assert.deepEqual([written?.decision, written?.comment], ["redo", "Make it rounder"]);
  });

  test("a failed redo does not join the images selected since", async () => {
    await open();
    const redone = await pick(2);
    await breakPosts("Promise.reject(new TypeError('offline'))");
    await browser.key("r");
    await browser.type("Thinner outline");
    await browser.clickAt(button("grid-redo"));
    await browser.confirm("the redo");
    await browser.until(HELD, "the bar");
    const since = await pick(1);
    await browser.until("document.querySelector('.toast.error')", "the error", HOLD_MS + STORED_WITHIN_MS);
    assert.deepEqual(await selected(), since);
    assert.ok((await tiles()).includes(redone[0] as string));
  });

  test("Undo after an approval gives back the redo note that was open", async () => {
    await open();
    await pick(1);
    await browser.key("r");
    await browser.type("Half a thought");
    await browser.clickAt(button("grid-approve"));
    await browser.until(HELD, "the bar");
    await browser.evaluate("document.querySelector('[data-held] button').click()");
    assert.equal(await browser.evaluate(`${NOTE}?.value`), "Half a thought");
  });

  test("Undo keeps a redo note typed since the decision, on the images it was typed for", async () => {
    await open();
    const [approved] = await pick(1);
    await browser.key("a");
    await browser.until(HELD, "the bar");
    const since = await pick(1);
    await browser.key("r");
    await browser.type("Typed since");
    await browser.evaluate("document.querySelector('[data-held] button').click()");
    assert.equal(await browser.evaluate(`${NOTE}?.value`), "Typed since");
    assert.deepEqual(await selected(), since);
    assert.ok((await tiles()).includes(approved as string));
  });

  test("Undo of a redo gives its note back over an empty one", async () => {
    await open();
    const redone = await pick(1);
    await browser.key("r");
    await browser.type("Thinner outline");
    await browser.clickAt(button("grid-redo"));
    await browser.confirm("the redo");
    await browser.until(HELD, "the bar");
    await pick(1);
    await browser.key("r");
    await browser.evaluate("document.querySelector('[data-held] button').click()");
    assert.equal(await browser.evaluate(`${NOTE}?.value`), "Thinner outline");
    assert.deepEqual(await selected(), redone);
  });

  test("with the dashboard gone, the page says it cannot tell and offers to try again, and the next visit tells", async () => {
    await open();
    await pick(2);
    await breakPosts("Promise.reject(new TypeError('offline'))");
    await browser.evaluate(`(() => {
      const fetchOf = window.fetch;
      window.fetch = (url, options) =>
        String(url).includes("settled") ? Promise.reject(new TypeError("offline")) : fetchOf(url, options);
    })()`);
    await browser.key("a");
    await browser.until(HELD, "the bar");
    await browser.evaluate("dispatchEvent(new Event('pagehide'))");
    await browser.until("document.querySelector('.toast.error')", "the error");
    assert.match(await text(".toast.error"), /has not answered your decision on 2 images.*Try again/);
    await open();
    await browser.until("document.querySelector('.toast.error')", "the verdict");
    assert.match(await text(".toast.error"), /2 images were not recorded/);
  });

  test("an old request that breaks after another try does not tell a loss", async () => {
    await open();
    const assets = await pick(1);
    await breakPosts(`window.sent.length === 1
      ? new Promise((_, reject) => { window.breakFirst = () => reject(new TypeError("offline")); })
      : new Promise((resolve) => { window.answerSecond = () => resolve(window.realFetch(url, options)); })`);
    await browser.evaluate(`{
      const later = window.setTimeout;
      window.setTimeout = (run, ms, ...more) => later(run, ms === 30000 ? 300 : ms, ...more);
    }`);
    await browser.key("a");
    await browser.until(HELD, "the bar");
    await browser.evaluate("dispatchEvent(new Event('pagehide'))");
    await browser.until("document.querySelector('.toast.error button')", "the message");
    await browser.evaluate("document.querySelector('.toast.error button').click()");
    await browser.evaluate("window.breakFirst()");
    await new Promise((r) => setTimeout(r, 200));
    assert.doesNotMatch(await text(".toasts"), /not recorded/);
    await browser.evaluate("window.answerSecond()");
    assert.equal((await untilRecorded(assets)).length, 1);
    await browser.until("!document.querySelector('.toast.error')", "no message left");
  });

  test("a browser that cannot store the reminder still sends the decision", async () => {
    await open();
    const assets = await pick(1);
    await browser.evaluate(
      "Storage.prototype.setItem = () => { throw new DOMException('full', 'QuotaExceededError'); }",
    );
    await browser.key("a");
    await browser.until(HELD, "the bar");
    await browser.evaluate("dispatchEvent(new Event('pagehide'))");
    assert.equal((await untilRecorded(assets, STORED_WITHIN_MS)).length, 1);
  });

  test("a decision too large to send while the page closes is refused before it is held", async () => {
    await open();
    const assets = await pick(1);
    await browser.key("r");
    await browser.evaluate(
      `(() => { ${NOTE}.value = "x".repeat(61000); ${NOTE}.dispatchEvent(new Event("input", { bubbles: true })); })()`,
    );
    await browser.clickAt(button("grid-redo"));
    await browser.confirm("the redo");
    await browser.until("document.querySelector('.toast.error')", "the refusal");
    assert.match(await text(".toast.error"), /shorten the note/);
    assert.equal(await browser.evaluate(HELD), null);
    assert.deepEqual(await selected(), assets);
  });

  test("leaving Review for another place keeps the hold and its Undo", async () => {
    await open();
    const assets = await pick(1);
    await browser.key("a");
    await browser.until(HELD, "the bar");
    await browser.evaluate(`document.querySelector('#side a[href$="/pipeline"]').click()`);
    await browser.until("location.pathname.endsWith('/pipeline')", "Pipeline");
    assert.match(await text("[data-held]"), /Undo/);
    assert.equal((await untilRecorded(assets, HOLD_MS + STORED_WITHIN_MS)).length, 1);
  });

  test("a reload during the hold writes the decision", async () => {
    await open();
    const assets = await pick(3);
    await browser.key("a");
    await browser.until(HELD, "the bar");
    await browser.send("Page.reload");
    assert.equal((await untilRecorded(assets, HOLD_MS / 2)).length, 3);
    await browser.until(GRID, "the page again");
    assert.ok(!(await tiles()).some((asset) => assets.includes(asset)));
    assert.equal(await browser.evaluate("document.querySelector('.toast.error')"), null);
  });

  test("a page hidden during the hold writes the decision", async () => {
    await open();
    const assets = await pick(2);
    await browser.key("a");
    await browser.until(HELD, "the bar");
    await browser.evaluate(`(() => {
      Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    })()`);
    assert.equal((await untilRecorded(assets, HOLD_MS / 2)).length, 2);
  });

  for (const [what, answer, reason] of [
    ["no connection", "Promise.reject(new TypeError('offline'))", /could not reach the dashboard/],
    [
      "an error of the server",
      "Promise.resolve(new Response(JSON.stringify({ error: 'the store is locked' }), { status: 500 }))",
      /the store is locked/,
    ],
  ] as const)
    test(`${what} brings the images back with an error that counts them`, async () => {
      await open();
      const assets = await pick(3);
      await breakPosts(answer);
      await browser.key("a");
      await browser.until(HELD, "the bar");
      await browser.until("document.querySelector('.toast.error')", "the error", HOLD_MS + STORED_WITHIN_MS);
      assert.match(await text(".toast.error"), /3 images were not recorded/);
      assert.match(await text(".toast.error"), reason);
      assert.deepEqual((await tiles()).slice(0, 3), assets);
      assert.deepEqual(recorded(assets), []);
    });

  test("only the images the server refused come back", async () => {
    await open();
    const [refused, kept] = (await pick(2)) as [string, string];
    await browser.evaluate(`(() => {
      const real = window.fetch;
      window.fetch = (url, options) => real(url, options?.method === "POST" ? { ...options, body: options.body.replace(${JSON.stringify(refused)}, "no_such_lamp") } : options)
        .then(async (res) => options?.method === "POST" ? new Response((await res.text()).replace("no_such_lamp", ${JSON.stringify(refused)}), { status: res.status }) : res);
    })()`);
    await browser.key("a");
    await browser.until("document.querySelector('.toast.error')", "the error", HOLD_MS + STORED_WITHIN_MS);
    assert.match(await text(".toast.error"), /1 of 2 images was not recorded/);
    assert.equal(recorded([kept]).length, 1);
    const left = await tiles();
    assert.ok(left.includes(refused) && !left.includes(kept));
  });

  test("a decision lost while the page closed is told on the next visit", async () => {
    await open();
    const assets = await pick(2);
    await breakPosts("new Promise(() => undefined)");
    await browser.key("a");
    await browser.until(HELD, "the bar");
    await browser.send("Page.reload");
    await browser.until("document.querySelector('.toast.error')", "the error after the reload");
    assert.match(await text(".toast.error"), /2 images were not recorded/);
    assert.ok(assets.every((asset) => recorded([asset]).length === 0));
  });

  test("images that arrive while a decision is written are not hidden by an older answer", async () => {
    await open();
    await pick(1);
    await browser.key("a");
    await browser.until(HELD, "the bar");
    await browser.evaluate(`(() => {
      const fetchOf = window.fetch;
      window.fetch = async (url, options) => {
        const answer = await fetchOf(url, options);
        if (!String(url).endsWith("/api/inbox") || window.releaseOlder) return answer;
        await new Promise((release) => { window.releaseOlder = release; });
        return answer;
      };
    })()`);
    await browser.until("window.releaseOlder", "the older answer", HOLD_MS + STORED_WITHIN_MS);
    const file = picture("late", 128, 128);
    assert.equal(
      addBatch(world, batch(world, "late-1", ["fig_badge", "kiwi_badge"], [drawn("concept", file)])).code,
      0,
    );
    assert.equal(cli(world, "run").code, 0);
    const late = `document.querySelector('.rv-tile[data-asset="fig_badge"]')`;
    await browser.until(late, "the new image", 15_000);
    await browser.evaluate("window.releaseOlder()");
    await browser.until(
      "!Object.keys(localStorage).some((key) => key.startsWith('review-unconfirmed'))",
      "the write to settle",
    );
    assert.equal(await browser.evaluate(`Boolean(${late})`), true);
  });

  test("small images that reach a list emptied of large ones open in the grid", async () => {
    await open(await listOf(POSTERS[0] as string), ONE);
    for (let left = POSTERS.length; left > 0; left--) {
      await browser.until(`${ONE} && !document.querySelector('.rv-stamp')`, "a poster");
      const shown = await text(".inbox-detail h2");
      await browser.key("a");
      await browser.until(
        `document.querySelector('.inbox-detail h2')?.textContent !== ${JSON.stringify(shown)}`,
        "the next one",
      );
    }
    const small = ["pear_badge", "plum_badge"];
    const file = picture("badge", 128, 128);
    assert.equal(addBatch(world, batch(world, "badges-1", small, [drawn("final", file)])).code, 0);
    assert.equal(cli(world, "run").code, 0);
    const list = new URLSearchParams((await listOf(small[0] as string)).split("?")[1]).get("list");
    const tab = `document.querySelector('[data-gate-tab][data-list="${list}"]')`;
    await browser.until(tab, "the list again", 15_000);
    await browser.evaluate(`${tab}.click()`);
    await browser.until(`document.querySelector('.rv-tile[data-asset="pear_badge"]')`, "the badges in the grid");
  });

  for (const viewport of PHONES)
    test(`at ${viewport.width} wide three columns, a tap selects and the buttons stay above the menu`, async () => {
      await browser.viewport(viewport);
      await open();
      const asset = (await tiles())[0] as string;
      await browser.tap(tile(asset));
      await browser.until(`document.querySelector(${JSON.stringify(tile(asset))}).ariaPressed === "true"`, "the tap");
      const placed = () =>
        browser.evaluate<{
          columns: number;
          sideways: number;
          inReach: boolean[];
          menuTop: number;
          low: number;
        }>(`(() => {
          const box = (selector) => document.querySelector(selector).getBoundingClientRect();
          const reach = (selector) => { const e = document.querySelector(selector); const r = e.getBoundingClientRect(); return e.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)); };
          return {
            columns: new Set([...document.querySelectorAll('.rv-tile')].map((t) => Math.round(t.getBoundingClientRect().left))).size,
            sideways: document.documentElement.scrollWidth - innerWidth,
            inReach: [reach('[data-action=grid-approve]'), reach('[data-action=grid-redo]')],
            menuTop: box('#side').top,
            low: Math.max(box('[data-action=grid-approve]').bottom, box('[data-action=grid-redo]').bottom),
          };
        })()`);
      for (const at of ["top", "bottom"]) {
        await browser.evaluate(`scrollTo(0, ${at === "top" ? 0 : "document.body.scrollHeight"})`);
        const shown = await placed();
        assert.equal(shown.columns, 3);
        assert.ok(shown.sideways <= 0, JSON.stringify(shown));
        assert.deepEqual(shown.inReach, [true, true], at);
        assert.ok(shown.low <= shown.menuTop, JSON.stringify(shown));
      }
      await browser.tap(button("grid-redo"));
      await browser.until(`document.activeElement === ${NOTE}`, "the note with the cursor in it");
      assert.equal(await browser.evaluate("document.querySelector('.toast.error')"), null);
      assert.ok((await placed()).sideways <= 0);
    });

  test("a list with an image that cannot be shown stays one by one", async () => {
    const unseen = stage("final", { gate: "owner", params: { files: ["notes.txt"] } });
    assert.equal(addBatch(world, batch(world, "paintings-1", PAINTINGS, [unseen])).code, 0);
    assert.equal(cli(world, "run").code, 0);
    await open();
    await browser.clickAt(`${button("review-mode")}[data-mode="grid"]`);
    await open(await listOf(PAINTINGS[0] as string), ONE);
    assert.equal(await browser.evaluate("document.querySelectorAll('.rv-tile, [data-action=review-mode]').length"), 0);
  });

  test("an answer lost while the server still records is not told as a loss", async () => {
    await open();
    const all = await tiles();
    await breakPosts(`(async () => {
      const waiting = async () => (await (await window.realFetch("${page("/api/inbox")}")).json()).total;
      const before = await waiting();
      window.realFetch(url, options);
      while ((await waiting()) === before);
      throw new TypeError("offline");
    })()`);
    await browser.clickAt(button("grid-all"));
    await browser.key("a");
    await browser.until(HELD, "the bar");
    await browser.evaluate("dispatchEvent(new Event('pagehide'))");
    await untilRecorded(all, STORED_WITHIN_MS);
    await browser.until(
      "!Object.keys(localStorage).some((key) => key.startsWith('review-unconfirmed'))",
      "the write to settle",
      15_000,
    );
    assert.equal(await browser.evaluate("document.querySelector('.toast.error')"), null);
  });
});
