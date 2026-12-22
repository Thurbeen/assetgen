import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { scratchFolder, writePng } from "../../core/test/mesh/shapes.ts";
import { addBatch, batch, cli, makeWorld, stage, tempDir } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const DESKTOP = VIEWPORTS.find((v) => v.name === "desktop") as Viewport;
const PHONE = VIEWPORTS.find((v) => v.name === "phone-360") as Viewport;
const ASSETS = Array.from({ length: 200 }, (_, n) => `crate-${String(n).padStart(3, "0")}`);
const TILE = "document.querySelector('.asset-tile img')";
const PANEL = "document.querySelector('.asset-panel .asset-hero img')";

const VISIBLE = `(e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 1 && r.height > 1 && s.visibility !== "hidden" && s.display !== "none" && !e.closest("[hidden]") && !e.closest(".sr-only") && !e.closest("details:not([open]) > :not(summary)"); }`;
const CORAL = `(() => {
  const visible = ${VISIBLE};
  const probe = document.createElement("i");
  probe.style.color = "var(--coral)";
  document.body.append(probe);
  const tone = getComputedStyle(probe).color;
  probe.remove();
  const ownText = (e) => [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
  const wears = (e) => { const s = getComputedStyle(e); return s.backgroundColor === tone || (s.color === tone && ownText(e)) || (s.borderTopColor === tone && parseFloat(s.borderTopWidth) > 0); };
  const coral = [...document.querySelectorAll("body *")].filter(visible).filter(wears);
  return coral.filter((e) => !coral.some((outer) => outer !== e && outer.contains(e)))
    .map((e) => (e.matches("a, button, summary, input") ? "control " : "") + e.textContent.trim());
})()`;
const TILE_BOXES = `[...document.querySelectorAll('.asset-tile')].map((t) => { const r = t.getBoundingClientRect(); return [t.dataset.asset, Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)].join(" "); })`;

describe("Assets: a grid of pictures that stops at 60, and an asset inspector beside it", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let dashboard: { server: ChildProcess; base: string };
  let page: string;

  before(async () => {
    const world = makeWorld();
    const front = writePng(scratchFolder(), "front", 48, 48, (x, y) => [x * 4, y * 4, 140, 255]);
    const assets = ASSETS.map((id) => ({
      id,
      kind: "prop",
      params: { concept: { copies: { "concept.png": front } } },
    }));
    const stages = [stage("concept", { gate: "owner" }), stage("shape", { needs: ["concept"] })];
    assert.equal(addBatch(world, batch(world, "props-1", assets, stages)).code, 0);
    assert.equal(cli(world, "run").code, 0);
    const config = join(tempDir("dashboard-assets-page"), "dashboard.json");
    writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", name: "Demo", store: world.store }] }));
    dashboard = await startDashboard(["--config", config]);
    page = `${dashboard.base}/p/demo/assets`;
    browser = await Browser.launch(chromium as string);
  });

  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  test("200 assets render 60 picture tiles, and Show more adds the next 60", async () => {
    await browser.viewport(DESKTOP);
    await browser.open(page, TILE);
    assert.equal(await browser.evaluate<number>("document.querySelectorAll('.asset-tile').length"), 60);
    assert.equal(await browser.evaluate<number>("document.querySelectorAll('.asset-tile .pic img').length"), 60);
    await browser.evaluate(`document.querySelector('[data-action="more-assets"]').click()`);
    await browser.until("document.querySelectorAll('.asset-tile').length === 120", "the next 60 tiles");
    await browser.evaluate(`document.querySelector('[data-filter="state"][data-value="waiting-for-you"]').click()`);
    await browser.until("document.querySelectorAll('.asset-tile').length === 60", "a new filter to stop at 60 again");
  });

  for (const viewport of [DESKTOP, PHONE])
    test(`opening an asset does not move a tile at ${viewport.name}`, async () => {
      await browser.viewport(viewport);
      await browser.open(page, TILE);
      await browser.evaluate("scrollTo(0, 700)");
      await browser.until("scrollY > 0", "the grid to scroll");
      const before = await browser.evaluate<string[]>(TILE_BOXES);
      await browser.evaluate(`document.querySelector('.asset-tile[data-asset="${ASSETS[9]}"]').click()`);
      await browser.until(PANEL, "the asset inspector");
      assert.equal(await browser.evaluate<string>("location.pathname"), "/p/demo/assets");
      assert.deepEqual(await browser.evaluate<string[]>(TILE_BOXES), before);
      assert.equal(
        await browser.evaluate<string>(`document.querySelector('.asset-tile[aria-current="true"]')?.dataset.asset`),
        ASSETS[9],
      );
      const nameShown = await browser.evaluate<boolean>(`(() => {
        const name = [...document.querySelectorAll('#bar *, #side *')].find((e) => e.textContent.trim() === "Demo" && e.getBoundingClientRect().width > 0);
        if (!name) return false;
        const r = name.getBoundingClientRect();
        return name.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
      })()`);
      if (viewport === PHONE) assert.ok(nameShown, "the project's name stays on screen beside the inspector");
      assert.ok(
        await browser.evaluate<boolean>("Boolean(document.activeElement.closest('.asset-panel'))"),
        "focus moves into the inspector",
      );
      if (viewport === PHONE)
        assert.ok(
          await browser.evaluate<boolean>("document.querySelector('.assets-grid').inert"),
          "the covered grid is inert",
        );
      await browser.key("Escape");
      await browser.until("!document.querySelector('.asset-panel')", "Escape to close the inspector");
      assert.equal(await browser.evaluate<string>("document.activeElement.dataset.asset"), ASSETS[9]);
      assert.deepEqual(await browser.evaluate<string[]>(TILE_BOXES), before);
    });

  test("leaving the inspector for Review starts the Review page at the top", async () => {
    await browser.viewport(DESKTOP);
    await browser.open(page, TILE);
    await browser.evaluate("scrollTo(0, 700)");
    await browser.until("scrollY > 0", "the grid to scroll");
    await browser.evaluate(`document.querySelector('.asset-tile[data-asset="${ASSETS[9]}"]').click()`);
    await browser.until(PANEL, "the asset inspector");
    await browser.evaluate(`(() => {
      const tall = document.createElement("style");
      tall.textContent = "body { min-height: 6000px }";
      document.head.append(tall);
      document.querySelector('.asset-panel a[href*="filter=all"]').click();
    })()`);
    await browser.until("!document.querySelector('.asset-panel')", "the Review page");
    assert.equal(await browser.evaluate<number>("scrollY"), 0);
  });

  test("the inspector shows the asset on a lit stage, outputs by stage, and For agents closed", async () => {
    await browser.viewport(DESKTOP);
    await browser.open(`${page}?asset=${ASSETS[2]}`, PANEL);
    const shown = await browser.evaluate<{
      turntable: boolean;
      stages: number;
      agents: boolean;
      onScreen: boolean;
    }>(`(() => {
      const panel = document.querySelector('.asset-panel');
      const r = panel.querySelector('.asset-hero').getBoundingClientRect();
      return {
        turntable: Boolean(panel.querySelector('.asset-hero [data-turntable]')),
        stages: panel.querySelectorAll('.asset-stages [data-stage]').length,
        agents: Boolean(panel.querySelector('details.asset-agents:not([open]) .pf-doors')),
        onScreen: r.top >= 0 && r.bottom <= innerHeight,
      };
    })()`);
    assert.ok(shown.turntable, "room for the turntable in the hero");
    const board = (await (await fetch(`${dashboard.base}/p/demo/api/board`)).json()) as { columns: unknown[] };
    assert.equal(shown.stages, board.columns.length);
    assert.ok(shown.agents, "For agents closed at rest");
    assert.ok(shown.onScreen, "the hero is on the first screen");
  });

  for (const viewport of [DESKTOP, PHONE])
    for (const [what, url, ready] of [
      ["the grid", "", TILE],
      ["an open asset", `?asset=${ASSETS[3]}`, PANEL],
    ] as const)
      test(`${what} holds one coral control at rest at ${viewport.name}`, async () => {
        await browser.viewport(viewport);
        await browser.open(`${page}${url}`, ready);
        const coral = await browser.evaluate<string[]>(CORAL);
        assert.ok(coral.length <= 1, coral.join(" | "));
        for (const thing of coral) assert.match(thing, /^control /);
      });

  test("every Assets feature stays reachable: search, state, review status, QA, kind, files, rerun and run only", async () => {
    await browser.viewport(DESKTOP);
    await browser.open(page, TILE);
    const filters = await browser.evaluate<Record<string, boolean>>(`({
      search: Boolean(document.querySelector('#asset-search')),
      state: document.querySelectorAll('[data-filter="state"]').length === 6,
      folded: Boolean(document.querySelector('details.asset-more-filters:not([open])')),
      status: Boolean(document.querySelector('details.asset-more-filters [data-filter="status"]')),
      qa: Boolean(document.querySelector('details.asset-more-filters [data-filter="qa"]')),
      kind: Boolean(document.querySelector('details.asset-more-filters #asset-kind')),
    })`);
    assert.deepEqual(filters, { search: true, state: true, folded: true, status: true, qa: true, kind: true });
    await browser.open(`${page}?asset=${ASSETS[4]}&stage=batch-a`, PANEL);
    await browser.until(
      "document.querySelector('.asset-panel .asset-step[data-step=\"concept\"] .stage-file')",
      "the concept files",
    );
    const panel = await browser.evaluate<Record<string, boolean>>(`(() => {
      const step = document.querySelector('.asset-panel .asset-step[data-step="concept"]');
      return {
        rerun: Boolean(step.querySelector('[data-action="rerun"]')),
        only: Boolean(step.querySelector('[data-action="stage-only"]')),
        provenance: Boolean(step.querySelector('details.provenance')),
      };
    })()`);
    assert.deepEqual(panel, { rerun: true, only: true, provenance: true });
  });

  test("a project with no asset shows only the drawn empty state", async () => {
    const config = join(tempDir("dashboard-assets-empty"), "dashboard.json");
    writeFileSync(config, JSON.stringify({ projects: [{ id: "bare", name: "Bare", store: makeWorld().store }] }));
    const bare = await startDashboard(["--config", config]);
    try {
      await browser.viewport(DESKTOP);
      await browser.open(`${bare.base}/p/bare/assets`, "document.querySelector('#main .empty-state')");
      const around = await browser.evaluate<string[]>(
        `[...document.querySelectorAll('#main :is(a, button, input, select, summary)')].filter((e) => !e.closest('.empty-state')).filter(${VISIBLE}).map((e) => e.textContent.trim() || e.id)`,
      );
      assert.deepEqual(around, []);
    } finally {
      bare.server.kill();
    }
  });
});
