import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { batch, stage } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { answer, emptyProject, fileOf } from "./command-support.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const DESKTOP = VIEWPORTS.find(({ name }) => name === "desktop") as Viewport;
const FOLD = "document.querySelector('main .agents-fold')";
const DOOR = (id: string) => `${FOLD}.querySelector('[data-door="${id}"]')`;
const REDRAWS = `${DOOR("file")}.click()`;
describe("a redraw in the middle of a click does not undo it", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let server: ChildProcess;
  let project: string;

  before(async () => {
    const at = emptyProject();
    answer(at, "batch", "add", fileOf("mugs.json", batch(at.world, "mugs", ["mug"], [stage("concept")])));
    const dashboard = await startDashboard(["--config", at.config]);
    server = dashboard.server;
    project = `${dashboard.base}/p/demo`;
  });

  beforeEach(async () => {
    browser = await Browser.launch(chromium as string);
    await browser.viewport(DESKTOP);
  });

  afterEach(() => browser?.close());
  after(() => server?.kill());

  async function openSettings(page: string) {
    await browser.open(`${project}/settings/${page}`, FOLD);
    await sleep(500);
  }

  async function press(element: string) {
    const point = await browser.evaluate<{ x: number; y: number }>(
      `(() => { window.pressed = ${element}; const box = window.pressed.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()`,
    );
    const mouse = (type: string) =>
      browser.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
    await mouse("mousePressed");
    return () => mouse("mouseReleased");
  }

  test("a button pressed while the page redraws is clicked", async () => {
    await openSettings("pipeline");
    await browser.evaluate(`${FOLD}.querySelector("summary").click()`);
    await browser.until(`${FOLD}.open`, "the panel to open");
    await browser.evaluate(`${DOOR("api")}.scrollIntoView({ block: "center" })`);
    const release = await press(DOOR("api"));
    await browser.evaluate(REDRAWS);
    assert.equal(await browser.evaluate("window.pressed.isConnected"), true);
    await release();
    await browser.until(`${DOOR("api")}.getAttribute("aria-pressed") === "true"`, "the pressed door");
  });

  test("a link pressed while the page redraws is followed", async () => {
    await openSettings("pipeline");
    const release = await press(`document.querySelector('main a[data-nav][href$="/settings/projects"]')`);
    await browser.evaluate(REDRAWS);
    await release();
    await browser.until("location.pathname.endsWith('/settings/projects')", "the page of the link");
  });

  test("a panel heading pressed while the page redraws opens its panel", async () => {
    await openSettings("pipeline");
    await browser.evaluate(`${FOLD}.scrollIntoView({ block: "center" })`);
    const release = await press(`${FOLD}.querySelector("summary")`);
    await browser.evaluate(REDRAWS);
    await release();
    await browser.until(`${DOOR("file")}.getAttribute("aria-pressed") === "true"`, "the redraw that waited");
    assert.equal(await browser.evaluate(`${FOLD}.open`), true);
  });

  for (const ending of ["pointercancel", "dragend", "contextmenu"])
    test(`a press that ends with ${ending} lets the redraw that waited through`, async () => {
      await openSettings("pipeline");
      await press(`document.querySelector('main a[data-nav][href$="/settings/projects"]')`);
      await browser.evaluate(REDRAWS);
      await browser.evaluate(`document.dispatchEvent(new Event("${ending}", { bubbles: true }))`);
      await browser.until(`${DOOR("file")}.getAttribute("aria-pressed") === "true"`, "the redraw that waited");
    });

  test("the Advanced part of a stage keeps what the click did when the page redraws right after it", async () => {
    const advanced = "document.querySelector('.pl-advanced')";
    await openSettings("pipeline");
    await browser.evaluate("document.querySelector('.pl-row[data-stage] button, .pl-row[data-stage] a')?.click()");
    await browser.until(advanced, "the Advanced part");
    for (const [door, isOpen] of [
      ["file", true],
      ["cli", false],
    ] as const) {
      const afterTheRedraw = await browser.evaluate<boolean>(
        `${advanced}.querySelector("summary").click(); ${DOOR(door)}.click(); ${advanced}.open`,
      );
      assert.equal(afterTheRedraw, isOpen);
      await sleep(300);
      assert.equal(await browser.evaluate<boolean>(`${advanced}.open`), isOpen, "it stays so");
    }
  });
});
