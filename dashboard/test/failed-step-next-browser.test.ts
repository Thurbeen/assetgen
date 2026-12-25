import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { addBatch, batch, cli, makeWorld, stage, tempDir } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const DESKTOP = VIEWPORTS.find((v) => v.name === "desktop") as Viewport;
const PHONE = VIEWPORTS.find((v) => v.name === "phone-360") as Viewport;
const FAILED_STEP = `document.querySelector('[data-run="lamp|lamps-1"] li.step.s-failed')`;
const NEXT = `${FAILED_STEP}.querySelector('[data-failed-next]')`;

describe("Activity: a failed job says what happens next and what to tell the agent", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let dashboard: { server: ChildProcess; base: string };

  before(async () => {
    const world = makeWorld();
    const lamp = { id: "lamp", kind: "prop", params: { concept: { fail: "the worker ran out of memory" } } };
    assert.equal(addBatch(world, batch(world, "lamps-1", [lamp, "stool"], [stage("concept")])).code, 0);
    cli(world, "run");
    const config = join(tempDir("failed-step-next"), "dashboard.json");
    writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", name: "Demo", store: world.store }] }));
    dashboard = await startDashboard(["--config", config]);
    browser = await Browser.launch(chromium as string);
  });

  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  for (const viewport of [DESKTOP, PHONE])
    test(`on ${viewport.name}, the failed step names the retry and its command`, async () => {
      await browser.viewport(viewport);
      await browser.open(
        `${dashboard.base}/p/demo/activity?run=${encodeURIComponent("lamp|lamps-1")}`,
        "document.querySelector('#runs .run-asset')",
      );
      await browser.until(FAILED_STEP, "the failed step of lamp");
      const said = await browser.evaluate<string>(`${NEXT} ? ${NEXT}.textContent : ""`);
      assert.match(said, /The next run of lamps-1 tries it again/);
      assert.equal(
        await browser.evaluate<string>(`${NEXT}.querySelector('code').textContent`),
        "thurcast batch run lamps-1",
      );
      const overflows = await browser.evaluate<number>(
        `document.documentElement.scrollWidth - document.documentElement.clientWidth`,
      );
      assert.equal(overflows, 0);
    });
});
