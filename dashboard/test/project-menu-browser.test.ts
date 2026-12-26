import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { after, before, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Browser, findChromium, VIEWPORTS } from "./browser.ts";
import { emptyProject } from "./command-support.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const MENU = "document.querySelector('#bar .switcher')";
const KEEPS_THE_LIVE_UPDATE = `window.EventSource = class extends EventSource {
  constructor(url) {
    super(url);
    window.live = this;
    this.addEventListener("update", ({ data }) => { window.lastUpdate = data; });
  }
};`;
const redrawsTheBar = (name: string) => `{
  const update = JSON.parse(window.lastUpdate);
  update.summary.project.name = "${name}";
  for (const project of update.summary.projects) project.name = "${name}";
  window.live.dispatchEvent(new MessageEvent("update", { data: JSON.stringify(update) }));
}`;

describe("the project menu keeps what the click did when the page redraws right after it", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let server: ChildProcess;
  let base: string;

  before(async () => {
    ({ server, base } = await startDashboard(["--config", emptyProject().config]));
    browser = await Browser.launch(chromium as string);
    await browser.send("Page.addScriptToEvaluateOnNewDocument", { source: KEEPS_THE_LIVE_UPDATE });
  });

  after(async () => {
    await browser?.close();
    server?.kill();
  });

  for (const viewport of VIEWPORTS)
    test(`at ${viewport.name} it opens, then closes`, async () => {
      await browser.viewport(viewport);
      await browser.open(`${base}/p/demo/activity`, `${MENU} && window.lastUpdate`);
      const clickThenRedraw = async (name: string) => {
        await browser.evaluate(`${MENU}.querySelector("summary").click(); ${redrawsTheBar(name)}`);
        await browser.until(`${MENU}.textContent.includes("${name}")`, "the redraw");
        await sleep(300);
        return browser.evaluate<boolean>(`${MENU}.open`);
      };
      assert.equal(await clickThenRedraw("Renamed"), true);
      assert.equal(await clickThenRedraw("Again"), false);
    });
});
