import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { addBatch, batch, cli, makeWorld, stage, tempDir } from "../../core/test/runner/support.ts";
import { Browser, findChromium, markedPng, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const PHONES = VIEWPORTS.filter((v) => v.name === "phone-360" || v.name === "phone-390") as Viewport[];
const WAITING = Array.from({ length: 12 }, (_, i) => `beacon_${String(i + 1).padStart(2, "0")}`);
const VIEWS = ["front", "back", "left", "right"];
const PAGES = [
  "/pipeline",
  "/review",
  "/assets",
  "/agents",
  "/agents?tab=capabilities",
  "/activity",
  "/settings",
  "/settings/style",
  "/settings/rental",
  "/settings/projects",
  "/settings/agents",
];

const pastTheRightEdge = (width: number) => `(() => {
  const shown = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 1 && r.height > 1 && s.visibility !== "hidden" && s.display !== "none"; };
  const label = (e) => e.tagName.toLowerCase() + (e.className && typeof e.className === "string" ? "." + e.className.trim().split(/\\s+/).join(".") : "");
  const areas = [...document.querySelectorAll("#bar, #side, .rv-film, .rv-strip, .rv-stage, .rv-decide")];
  return areas.flatMap((area) => [area, ...area.querySelectorAll("*")])
    .filter(shown)
    .filter((e) => !e.parentElement.closest(".rv-film"))
    .filter((e) => e.getBoundingClientRect().right > ${width} + 0.5)
    .map((e) => label(e) + " right=" + Math.round(e.getBoundingClientRect().right))
    .concat(document.documentElement.scrollWidth > ${width} ? ["page width=" + document.documentElement.scrollWidth] : []);
})()`;

describe("On a phone nothing in the bars or the Review sheet passes the right edge", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let dashboard: { server: ChildProcess; base: string };

  before(async () => {
    const world = makeWorld();
    const pictures = tempDir("phone-edge-pictures");
    const copies = Object.fromEntries(
      VIEWS.map((view, i) => {
        const file = join(pictures, `${view}.png`);
        writeFileSync(file, markedPng(48 + i * 8, 48 + i * 8));
        return [view === "front" ? "concept.png" : `concept_${view}.png`, file];
      }),
    );
    const drawn = stage("views", { gate: "owner", params: { files: [], copies } });
    assert.equal(addBatch(world, batch(world, "lanterns", WAITING, [drawn])).code, 0);
    assert.equal(cli(world, "run").code, 0);
    mkdirSync(join(world.store, "_pipeline"), { recursive: true });
    writeFileSync(
      join(world.store, "_pipeline", "coverage.json"),
      JSON.stringify({
        rows: WAITING.map((id) => ({ id, kind: "prop", status: "covered", round: "r1", present: VIEWS })),
      }),
    );
    const config = join(tempDir("dashboard-phone-edge"), "dashboard.json");
    writeFileSync(
      config,
      JSON.stringify({
        projects: [
          {
            id: "demo",
            name: "Harbor Lantern Workshop",
            store: world.store,
            progress: { coverage: "_pipeline/coverage.json" },
          },
          { id: "other", name: "Riverside Signal Foundry Annex", store: makeWorld().store },
        ],
      }),
    );
    dashboard = await startDashboard(["--config", config]);
    browser = await Browser.launch(chromium as string);
  });

  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  for (const phone of PHONES)
    test(`every page at ${phone.width} wide keeps the bars and the Review sheet inside the screen`, async () => {
      await browser.viewport(phone);
      const cut: string[] = [];
      for (const path of PAGES) {
        await browser.open(`${dashboard.base}/p/demo${path}`, "document.querySelector('#main h1')");
        if (path === "/review") {
          await browser.until("document.querySelector('[data-mode=one]')", "the view switch");
          await browser.evaluate("document.querySelector('[data-mode=one]').click()");
          await browser.until(
            `[...document.querySelectorAll('.rv-film img')].length > 0 && [...document.querySelectorAll('.rv-film img')].every((i) => i.complete)`,
            "the Review thumbnails",
          );
          assert.deepEqual(
            await browser.evaluate<number[]>(
              "[...document.querySelectorAll('.rv-film .inbox-item')].map((e) => Math.round(e.getBoundingClientRect().width)).filter((w) => w < 44)",
            ),
            [],
            "every film thumbnail stays a 44 px touch target",
          );
        }
        if (path === "/pipeline")
          await browser.until("document.querySelectorAll('.next-minis .pic').length > 1", "the next decision's views");
        await browser.until("document.querySelector('.machine-pulse')", "the machine dot");
        for (const item of await browser.evaluate<string[]>(pastTheRightEdge(phone.width)))
          cut.push(`${path}: ${item}`);
      }
      await browser.open(`${dashboard.base}/p/demo/pipeline`, "document.querySelector('#bar .switcher summary')");
      await browser.evaluate("document.querySelector('#bar .switcher summary').click()");
      await browser.until("document.querySelector('#bar .switcher').open", "the project sheet");
      for (const item of await browser.evaluate<string[]>(pastTheRightEdge(phone.width))) cut.push(`switcher: ${item}`);
      assert.deepEqual(cut, []);
    });
});
