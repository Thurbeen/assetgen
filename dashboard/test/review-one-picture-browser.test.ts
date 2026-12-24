import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { addBatch, batch, cli, makeWorld, stage, tempDir } from "../../core/test/runner/support.ts";
import { Browser, findChromium, markedPng, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const DESKTOP = VIEWPORTS.find((v) => v.name === "desktop") as Viewport;
const LAPTOP = VIEWPORTS.find((v) => v.name === "laptop") as Viewport;
const ONE_PICTURE = ["badge-icon-crafting-lantern_of_the_north", "figure-scout"];
const FOUR_VIEWS = ["kettle"];
const VIEWS = ["front", "back", "left", "right"];
const PHONES = VIEWPORTS.filter((v) => v.touch);
const DECISION_PANEL_MIN_WIDTH = 300;
const PICTURE_TO_DECISION_MAX_GAP = 16;

type Box = { left: number; right: number; top: number; bottom: number; width: number };

const BOXES = `(() => {
  const box = (e) => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width }; };
  return {
    panel: box(document.querySelector('.inbox-detail')),
    approve: box(document.querySelector('[data-action=step-approve]')),
    redo: box(document.querySelector('[data-action=step-redo]')),
    name: box(document.querySelector('.inbox-detail h2')),
    others: document.querySelectorAll('.rv-others img').length,
  };
})()`;

describe("Review gives the decision its full panel whatever the number of pictures", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let dashboard: { server: ChildProcess; base: string };
  const page = (path: string) => `${dashboard.base}/p/demo${path}`;
  const boxesOf = async (asset: string) => {
    await browser.open(
      page(`/review?asset=${asset}`),
      "document.querySelector('.rv-stage img')?.complete && document.querySelector('[data-action=step-redo]')",
    );
    return browser.evaluate<{ panel: Box; approve: Box; redo: Box; name: Box; others: number }>(BOXES);
  };

  before(async () => {
    const world = makeWorld();
    const pictures = tempDir("review-one-picture");
    const picture = (name: string, width: number, height: number) => {
      const file = join(pictures, `${name}.png`);
      writeFileSync(file, markedPng(width, height));
      return file;
    };
    const one = { "final.png": picture("final", 512, 512) };
    const four = Object.fromEntries(VIEWS.map((view) => [`${view}.png`, picture(view, 64, 64)]));
    const drawn = (name: string, copies: Record<string, string>) =>
      stage(name, { gate: "owner", params: { files: [], copies } });
    assert.equal(addBatch(world, batch(world, "final-1", ONE_PICTURE, [drawn("final", one)])).code, 0);
    assert.equal(addBatch(world, batch(world, "views-1", FOUR_VIEWS, [drawn("concept", four)])).code, 0);
    assert.equal(cli(world, "run").code, 0);
    const config = join(tempDir("dashboard-review-one-picture"), "dashboard.json");
    writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", name: "Demo", store: world.store }] }));
    dashboard = await startDashboard(["--config", config]);
    browser = await Browser.launch(chromium as string);
  });

  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  for (const viewport of [DESKTOP, LAPTOP])
    for (const asset of ONE_PICTURE)
      test(`at ${viewport.width}x${viewport.height} a stage with one picture keeps Approve and Ask for a redo in reach for ${asset}`, async () => {
        await browser.viewport(viewport);
        const shown = await boxesOf(asset);
        assert.equal(shown.others, 0);
        assert.ok(shown.panel.width >= DECISION_PANEL_MIN_WIDTH, `the decision panel is ${shown.panel.width}px wide`);
        for (const [label, button] of [
          ["Approve", shown.approve],
          ["Ask for a redo", shown.redo],
        ] as const)
          assert.ok(
            button.top >= shown.panel.top && button.bottom <= shown.panel.bottom && button.bottom <= viewport.height,
            `${label} spans ${button.top} to ${button.bottom}, the panel ${shown.panel.top} to ${shown.panel.bottom}, the screen ends at ${viewport.height}`,
          );
        assert.ok(shown.name.right <= shown.panel.right + 1, "the name stays inside the panel");
      });

  for (const viewport of PHONES)
    test(`at ${viewport.width}x${viewport.height} the decision sits right under the picture`, async () => {
      await browser.viewport(viewport);
      await boxesOf(ONE_PICTURE[0] as string);
      const gap = await browser.evaluate<number>(
        "document.querySelector('.inbox-detail').getBoundingClientRect().top - document.querySelector('.rv-stage').getBoundingClientRect().bottom",
      );
      assert.ok(gap <= PICTURE_TO_DECISION_MAX_GAP, `${gap}px lie between the picture and the decision`);
    });

  test("a stage with several pictures keeps its column of other views beside the decision", async () => {
    await browser.viewport(DESKTOP);
    const shown = await boxesOf(FOUR_VIEWS[0] as string);
    assert.equal(shown.others, VIEWS.length - 1);
    assert.ok(shown.panel.width >= DECISION_PANEL_MIN_WIDTH, `the decision panel is ${shown.panel.width}px wide`);
  });
});
