import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { makeWorld, tempDir } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const DESKTOP = VIEWPORTS.find((v) => v.name === "desktop") as (typeof VIEWPORTS)[number];

const FONTS = [
  ["Bricolage Grotesque", "bricolage-grotesque"],
  ["Inter", "inter"],
  ["JetBrains Mono", "jetbrains-mono"],
] as const;

describe("the design's three fonts ship with the dashboard", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let dashboard: { server: ChildProcess; base: string };

  before(async () => {
    const config = join(tempDir("dashboard-fonts"), "dashboard.json");
    writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", name: "Demo", store: makeWorld().store }] }));
    dashboard = await startDashboard(["--config", config]);
    browser = await Browser.launch(chromium as string);
    await browser.viewport(DESKTOP);
  });

  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  test("each font and its licence are served from the dashboard itself", async () => {
    for (const file of ["bricolage-grotesque", "inter", "jetbrains-mono", "jetbrains-mono-bold"]) {
      const font = await fetch(`${dashboard.base}/${file}.woff2`);
      assert.equal(font.status, 200, `${file}.woff2`);
      assert.equal(font.headers.get("content-type"), "font/woff2");
    }
    for (const [, file] of FONTS) {
      const licence = await fetch(`${dashboard.base}/${file}.LICENSE.txt`);
      assert.equal(licence.status, 200, `${file}.LICENSE.txt`);
      assert.match(await licence.text(), /SIL OPEN FONT LICENSE/i);
    }
  });

  test("the page's font faces resolve to the served files for all three families", async () => {
    await browser.open(`${dashboard.base}/p/demo/pipeline`, "document.querySelector('.topbar h1')");
    for (const [family] of FONTS) {
      const faces = await browser.evaluate<number>(
        `document.fonts.load('700 16px "${family}"').then((faces) => faces.filter((f) => f.status === 'loaded').length)`,
      );
      assert.ok(faces > 0, `${family} is loaded`);
    }
  });
});
