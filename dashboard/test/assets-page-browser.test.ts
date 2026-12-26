import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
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
const TWO_VIEWS = "lamp-a";
const STATE_SEGMENTS = `[...document.querySelectorAll('[data-filter="state"]')].map((b) => [b.textContent.trim(), b.getAttribute("aria-pressed")])`;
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
    const folder = scratchFolder();
    const front = writePng(folder, "front", 48, 48, (x, y) => [x * 4, y * 4, 140, 255]);
    const assets = ASSETS.map((id) => ({
      id,
      kind: "prop",
      params: { concept: { copies: { "concept.png": front } } },
    }));
    const stages = [stage("concept", { gate: "owner" }), stage("shape", { needs: ["concept"] })];
    assert.equal(addBatch(world, batch(world, "props-1", assets, stages)).code, 0);
    assert.equal(cli(world, "run").code, 0);
    const drawn = join(world.store, TWO_VIEWS, "views", "r1");
    mkdirSync(drawn, { recursive: true });
    copyFileSync(front, join(drawn, "concept.png"));
    copyFileSync(
      writePng(folder, "back", 48, 48, (x, y) => [140, x * 4, y * 4, 255]),
      join(drawn, "concept_back.png"),
    );
    const files = { "views/r1/concept.png": "sha-front", "views/r1/concept_back.png": "sha-back" };
    writeFileSync(
      join(world.store, TWO_VIEWS, "manifest.json"),
      JSON.stringify({ rounds: { r1: { stages: { views: { files } } } } }),
    );
    mkdirSync(join(world.store, "_pipeline"), { recursive: true });
    writeFileSync(
      join(world.store, "_pipeline", "coverage.json"),
      JSON.stringify({
        rows: [
          { id: TWO_VIEWS, kind: "prop", status: "covered", round: "r1", present: ["front", "back"] },
          { id: ASSETS[0], kind: "prop", status: "covered", round: "r1", present: ["front"] },
        ],
      }),
    );
    const config = join(tempDir("dashboard-assets-page"), "dashboard.json");
    writeFileSync(
      config,
      JSON.stringify({
        projects: [{ id: "demo", name: "Demo", store: world.store, progress: { coverage: "_pipeline/coverage.json" } }],
      }),
    );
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

  test("a tile carries its picture, its name and one state, and the opened asset carries the rest", async () => {
    await browser.viewport(DESKTOP);
    await browser.open(page, TILE);
    await browser.until(
      "[...document.querySelectorAll('.asset-tile')].every((t) => t.querySelector('.asset-chips > *'))",
      "every tile to show its state",
    );
    const tiles = await browser.evaluate<{ asset: string; pictures: number; name: string; states: string[] }[]>(
      `[...document.querySelectorAll('.asset-tile')].map((t) => ({ asset: t.dataset.asset, pictures: t.querySelectorAll('.pic').length, name: t.querySelector('.asset-name')?.textContent.trim(), states: [...t.querySelectorAll('.asset-chips > *')].map((c) => c.textContent.trim()) }))`,
    );
    for (const tile of tiles) {
      assert.equal(tile.pictures, 1, tile.asset);
      assert.equal(tile.name, tile.asset);
      assert.equal(tile.states.length, 1, `${tile.asset}: ${tile.states.join(" | ")}`);
    }
    await browser.evaluate(`document.querySelector('.asset-tile[data-asset="${ASSETS[0]}"]').click()`);
    await browser.until(
      "document.querySelectorAll('.asset-panel .gallery-head .meta > :is(.badge, .chip)').length >= 2",
      "the opened asset to show its state and its review status",
    );
  });

  test("the state filters start with All, chosen at rest, and All shows every asset again", async () => {
    await browser.viewport(DESKTOP);
    await browser.open(page, TILE);
    const [all, ...states] = await browser.evaluate<[string, string][]>(STATE_SEGMENTS);
    assert.deepEqual(all, ["All", "true"]);
    assert.ok(
      states.every(([, pressed]) => pressed === "false"),
      "no state chosen at rest",
    );
    await browser.evaluate(`document.querySelector('[data-filter="state"][data-value="done"]').click()`);
    await browser.until(
      `!document.querySelector('.asset-tile') && ${STATE_SEGMENTS}.length > 0`,
      "the Done filter to hide every asset",
    );
    assert.deepEqual((await browser.evaluate<[string, string][]>(STATE_SEGMENTS))[0], ["All", "false"]);
    await browser.evaluate(`document.querySelector('[data-filter="state"]').click()`);
    await browser.until(
      `document.querySelectorAll('.asset-tile').length === 60 && ${STATE_SEGMENTS}.length > 0`,
      "All to show every asset",
    );
    assert.deepEqual((await browser.evaluate<[string, string][]>(STATE_SEGMENTS))[0], ["All", "true"]);
    assert.equal(await browser.evaluate<string>("location.search"), "");
  });

  test("the inspector switches the hero between an asset's views", async () => {
    await browser.viewport(DESKTOP);
    await browser.open(`${page}?asset=${TWO_VIEWS}`, PANEL);
    const views = `[...document.querySelectorAll('.asset-hero [data-action="hero-view"]')].map((b) => [b.dataset.view, b.getAttribute("aria-pressed")])`;
    await browser.until(`${views}.length === 2`, "a button for each view");
    assert.deepEqual(await browser.evaluate(views), [
      ["front", "true"],
      ["back", "false"],
    ]);
    await browser.evaluate(`document.querySelector('.asset-hero [data-view="back"]').click()`);
    await browser.until(`${PANEL}.src.includes("concept_back")`, "the back view in the hero");
    assert.deepEqual(await browser.evaluate(views), [
      ["front", "false"],
      ["back", "true"],
    ]);
    await browser.evaluate(`document.querySelector('.asset-hero [data-view="front"]').click()`);
    await browser.until(`!${PANEL}.src.includes("concept_back")`, "the front view again");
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
      assert.ok(
        await browser.evaluate<boolean>("Boolean(document.activeElement.closest('.asset-panel'))"),
        "focus moves into the inspector",
      );
      assert.ok(
        await browser.evaluate<boolean>(
          "['.assets-grid', '.assets-bar', '#side', '#bar'].every((covered) => document.querySelector(covered).inert)",
        ),
        "what the asset covers is inert",
      );
      await browser.key("Escape");
      await browser.until("!document.querySelector('.asset-panel')", "Escape to close the inspector");
      assert.equal(await browser.evaluate<string>("document.activeElement.dataset.asset"), ASSETS[9]);
      assert.deepEqual(await browser.evaluate<string[]>(TILE_BOXES), before);
    });

  test("closing an asset whose tile is not drawn yet leaves the focus in the page", async () => {
    await browser.viewport(DESKTOP);
    await browser.open(page, TILE);
    await browser.evaluate(`document.querySelector('.asset-tile[data-asset="${ASSETS[59]}"]').click()`);
    await browser.until(PANEL, "the last drawn asset");
    await browser.key("j");
    await browser.until(`document.querySelector('.asset-view h2').textContent === "${ASSETS[60]}"`, "the next one");
    await browser.key("Escape");
    await browser.until("!document.querySelector('.asset-view')", "the list");
    assert.equal(await browser.evaluate("document.activeElement.id"), "main");
  });

  test("leaving the inspector for Review starts the Review page at the top", async () => {
    await browser.viewport(DESKTOP);
    await browser.open(page, TILE);
    await browser.evaluate("scrollTo(0, 700)");
    await browser.until("scrollY > 0", "the grid to scroll");
    await browser.evaluate(`document.querySelector('.asset-tile[data-asset="${ASSETS[9]}"]').click()`);
    await browser.until(
      `document.querySelector('.asset-panel .asset-stage a[href*="/review?"]')`,
      "the inspector's Review link",
    );
    await browser.evaluate(`(() => {
      const tall = document.createElement("style");
      tall.textContent = "body { min-height: 6000px }";
      document.head.append(tall);
      document.querySelector('.asset-panel .asset-stage a[href*="/review?"]').click();
    })()`);
    await browser.until("!document.querySelector('.asset-panel')", "the Review page");
    assert.equal(await browser.evaluate<number>("scrollY"), 0);
  });

  test("the inspector shows the asset on a lit stage, outputs by step, and For agents closed", async () => {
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
        agents: Boolean(panel.querySelector('details.agents-fold:not([open]) .pf-doors')),
        onScreen: r.top >= 0 && r.bottom <= innerHeight,
      };
    })()`);
    assert.ok(shown.turntable, "room for the turntable in the hero");
    assert.equal(shown.stages, 3, "concept, shape and the next step in the recipe");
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
        assert.equal(coral.length, 1, coral.join(" | "));
        assert.match(coral[0], /^control /);
      });

  test("the filter bar is one row at 1440: search, six segments and Filters, with no count line", async () => {
    await browser.viewport(DESKTOP);
    await browser.open(page, TILE);
    const bar = await browser.evaluate<{ rows: number; segments: string[]; countLine: boolean }>(`(() => {
      const bar = document.querySelector('.assets-bar');
      const parts = [...bar.children].filter((e) => e.getBoundingClientRect().height > 0).map((e) => e.getBoundingClientRect());
      const below = parts.filter((r) => r.top >= parts[0].bottom).length;
      const shown = (e) => e.getBoundingClientRect().height > 1 && getComputedStyle(e).clip !== "rect(0px, 0px, 0px, 0px)";
      return {
        rows: below + 1,
        segments: [...bar.querySelectorAll(':scope > .segmented button')].map((b) => b.textContent.trim().split(" ")[0]),
        countLine: [...document.querySelectorAll('#main [role=status]')].filter(shown).some((e) => / of /.test(e.textContent)),
      };
    })()`);
    assert.deepEqual(bar, {
      rows: 1,
      segments: ["All", "Waiting", "Running", "Blocked", "Failed", "Done"],
      countLine: false,
    });
  });

  test("every Assets feature stays reachable: search, state, review status, QA, files, rerun and run only", async () => {
    await browser.viewport(DESKTOP);
    await browser.open(page, TILE);
    const filters = await browser.evaluate<Record<string, boolean>>(`({
      search: Boolean(document.querySelector('#asset-search')),
      state: document.querySelectorAll('.assets-bar > .segmented [data-filter="state"]').length === 6,
      queued: Boolean(document.querySelector('details.asset-more-filters [data-filter="state"][data-value="queued"]')),
      folded: Boolean(document.querySelector('details.asset-more-filters:not([open])')),
      status: Boolean(document.querySelector('details.asset-more-filters [data-filter="status"]')),
      qa: Boolean(document.querySelector('details.asset-more-filters [data-filter="qa"]')),
    })`);
    assert.deepEqual(filters, {
      search: true,
      state: true,
      queued: true,
      folded: true,
      status: true,
      qa: true,
    });
    await browser.open(`${page}?asset=${ASSETS[4]}&stage=concept`, PANEL);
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

  test("an opened Rounds list stays open when the page redraws, and starts closed on another asset", async () => {
    const rounds = "document.querySelector('.asset-panel .asset-rounds')";
    const backView = `document.querySelector('.asset-hero [data-view="back"]')`;
    await browser.viewport(DESKTOP);
    await browser.open(`${page}?asset=${TWO_VIEWS}`, `${rounds} && ${backView}`);
    await browser.evaluate(`${rounds}.querySelector("summary").click()`);
    await browser.until(`${rounds}.open`, "the rounds to open");
    await browser.evaluate(`${backView}.click()`);
    await browser.until(`${backView}.getAttribute("aria-pressed") === "true"`, "the page to redraw with the back view");
    assert.equal(await browser.evaluate(`${rounds}.open`), true);
    await browser.evaluate(`document.querySelector('.asset-tile[data-asset="${ASSETS[0]}"]').click()`);
    await browser.until(
      `document.querySelector('.asset-panel h2')?.textContent === "${ASSETS[0]}" && ${rounds}`,
      "the rounds of the other asset",
    );
    assert.equal(await browser.evaluate(`${rounds}.open`), false);
  });

  test("a Rounds list opened just before the page redraws stays open", async () => {
    const rounds = "document.querySelector('.asset-panel .asset-rounds')";
    const backView = `document.querySelector('.asset-hero [data-view="back"]')`;
    await browser.viewport(DESKTOP);
    await browser.open(`${page}?asset=${TWO_VIEWS}`, `${rounds} && ${backView}`);
    await browser.evaluate(`${rounds}.querySelector("summary").click(); ${backView}.click()`);
    await browser.until(`${backView}.getAttribute("aria-pressed") === "true"`, "the page to redraw with the back view");
    assert.equal(await browser.evaluate(`${rounds}.open`), true);
  });

  test("a filter pressed while the page redraws is applied", async () => {
    const done = `document.querySelector('[data-filter="state"][data-value="done"]')`;
    const anotherFilter = `document.querySelector('[data-filter="state"][data-value="queued"]')`;
    await browser.viewport(DESKTOP);
    await browser.open(page, TILE);
    const point = await browser.evaluate<{ x: number; y: number }>(
      `(() => { const box = ${done}.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()`,
    );
    const mouse = (type: string) =>
      browser.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
    await mouse("mousePressed");
    await browser.evaluate(`${anotherFilter}.click()`);
    await mouse("mouseReleased");
    await browser.until(`${done}.getAttribute("aria-pressed") === "true"`, "the pressed filter");
  });

  test("Provenance opened just before the page redraws stays open", async () => {
    const provenance = `document.querySelector('.asset-step[data-step="concept"] .provenance')`;
    const done = `document.querySelector('[data-filter="state"][data-value="done"]')`;
    await browser.viewport(DESKTOP);
    await browser.open(`${page}?asset=${ASSETS[4]}&stage=concept`, `${provenance} && ${done}`);
    await browser.evaluate(`${provenance}.querySelector("summary").click(); ${done}.click()`);
    await browser.until(`${done}.getAttribute("aria-pressed") === "true" && ${provenance}`, "the page to redraw");
    assert.equal(await browser.evaluate(`${provenance}.open`), true);
  });

  test("a project with no asset shows only New asset and the drawn empty state", async () => {
    const config = join(tempDir("dashboard-assets-empty"), "dashboard.json");
    writeFileSync(config, JSON.stringify({ projects: [{ id: "bare", name: "Bare", store: makeWorld().store }] }));
    const bare = await startDashboard(["--config", config]);
    try {
      await browser.viewport(DESKTOP);
      await browser.open(`${bare.base}/p/bare/assets`, "document.querySelector('#main .empty-state')");
      const around = await browser.evaluate<string[]>(
        `[...document.querySelectorAll('#main :is(a, button, input, select, summary)')].filter((e) => !e.closest('.empty-state')).filter(${VISIBLE}).map((e) => e.textContent.trim() || e.id)`,
      );
      assert.deepEqual(around, ["New asset"]);
    } finally {
      bare.server.kill();
    }
  });

  test("an asset drawn by the final stage shows that image on its tile, in its panel and in its rounds", async () => {
    const world = makeWorld();
    const folder = scratchFolder();
    const drawn = (stageName: string, file: string, id: string) => ({
      id,
      kind: "prop",
      params: {
        [stageName]: { copies: { [file]: writePng(folder, `${id}-${stageName}`, 48, 48, () => [90, 90, 90, 255]) } },
      },
    });
    const concepts = [drawn("concept", "concept.png", "lamp-redrawn")];
    const finals = ["lamp-final", "lamp-redrawn"].map((id) => drawn("final", "final.png", id));
    assert.equal(addBatch(world, batch(world, "concept-1", concepts, [stage("concept")])).code, 0);
    assert.equal(addBatch(world, { ...batch(world, "final-1", finals, [stage("final")]), round: "final-1" }).code, 0);
    assert.equal(cli(world, "run").code, 0);
    const config = join(tempDir("dashboard-assets-final"), "dashboard.json");
    writeFileSync(config, JSON.stringify({ projects: [{ id: "finals", name: "Finals", store: world.store }] }));
    const finished = await startDashboard(["--config", config]);
    const loaded = (selector: string) =>
      `[...document.querySelectorAll(${JSON.stringify(selector)})].some((i) => i.naturalWidth > 0 && i.src.includes("/final/final-1/final.png"))`;
    try {
      for (const viewport of [DESKTOP, PHONE])
        for (const { id } of finals) {
          await browser.viewport(viewport);
          await browser.open(`${finished.base}/p/finals/assets`, `document.querySelector('[data-asset="${id}"]')`);
          await browser.until(loaded(`[data-asset="${id}"] img`), `the final image on the tile of ${id}`);
          await browser.evaluate(`document.querySelector('[data-asset="${id}"]').click()`);
          await browser.until(loaded(".asset-hero img"), `the final image in the panel of ${id}`);
          await browser.until(
            `(document.querySelector('.asset-rounds')?.setAttribute("open", ""), ${loaded(".asset-rounds img")})`,
            `the final image in the rounds of ${id}`,
          );
        }
    } finally {
      finished.server.kill();
    }
  });
});
