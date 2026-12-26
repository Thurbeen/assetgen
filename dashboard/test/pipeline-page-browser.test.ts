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
const ASSETS = ["kettle", "stool", "anvil", "bucket", "easel"];
const STATIONS = "document.querySelector('.station [data-action=\"stage-pick\"]')";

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
    .map((e) => ({ control: e.matches("a, button, summary, input"), card: Boolean(e.closest(".next-decision")), text: e.textContent.trim() }));
})()`;

describe("the Pipeline page: stations with pictures, one next decision and the stage panel", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let dashboard: { server: ChildProcess; base: string };
  let page: string;

  before(async () => {
    const world = makeWorld();
    const front = writePng(scratchFolder(), "front", 64, 64, (x, y) => [x * 3, y * 3, 120, 255]);
    const assets = ASSETS.map((id) => ({
      id,
      kind: "prop",
      params: { concept: { copies: { "concept.png": front } } },
    }));
    const stages = [stage("concept", { gate: "owner" }), stage("shape", { needs: ["concept"] })];
    assert.equal(addBatch(world, batch(world, "props-1", assets, stages)).code, 0);
    assert.equal(cli(world, "run").code, 0);
    const config = join(tempDir("dashboard-pipeline-page"), "dashboard.json");
    const quiet = makeWorld();
    writeFileSync(
      config,
      JSON.stringify({
        projects: [
          { id: "demo", name: "Demo", store: world.store },
          { id: "quiet", name: "Quiet", store: quiet.store },
        ],
      }),
    );
    dashboard = await startDashboard(["--config", config]);
    page = `${dashboard.base}/p/demo/pipeline`;
    browser = await Browser.launch(chromium as string);
  });

  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  test("every station that holds assets shows their pictures", async () => {
    await browser.viewport(DESKTOP);
    await browser.open(page, "document.querySelector('.station img')");
    const stations = await browser.evaluate<{ assets: number; pictures: number }[]>(
      `[...document.querySelectorAll('.station')].map((s) => ({ assets: Number(s.dataset.assets), pictures: s.querySelectorAll('.station-pics .pic').length }))`,
    );
    assert.ok(stations.length >= 2, JSON.stringify(stations));
    assert.ok(
      stations.some((s) => s.assets > 0),
      JSON.stringify(stations),
    );
    for (const s of stations) assert.equal(s.pictures > 0, s.assets > 0, JSON.stringify(stations));
  });

  test("the one coral control is the next decision's, and the header holds no filled button", async () => {
    for (const viewport of [DESKTOP, PHONE]) {
      await browser.viewport(viewport);
      await browser.open(page, "document.querySelector('.next-decision .pic img')");
      const coral = await browser.evaluate<{ control: boolean; card: boolean; text: string }[]>(CORAL);
      assert.equal(coral.length, 1, `${viewport.name}: ${JSON.stringify(coral)}`);
      assert.ok(coral[0]?.control && coral[0].card, `${viewport.name}: ${JSON.stringify(coral)}`);
      assert.match(coral[0]?.text ?? "", /^Review 5/);
      assert.match(
        await browser.evaluate<string>(`document.querySelector('.next-decision h2').textContent`),
        new RegExp(`^(${ASSETS.join("|")})$`),
      );
    }
  });

  test("with nothing waiting, Start a run is the one coral control", async () => {
    await browser.viewport(DESKTOP);
    await browser.open(
      `${dashboard.base}/p/quiet/pipeline`,
      "document.querySelector('.next-decision.is-quiet')?.textContent.includes('Nothing waits')",
    );
    const coral = await browser.evaluate<{ control: boolean; card: boolean; text: string }[]>(CORAL);
    assert.deepEqual(
      coral.map((c) => [c.control, c.text]),
      [[true, "Start a run"]],
    );
  });

  test("Start a run, Show steps and Edit stages stay reachable from the header", async () => {
    await browser.viewport(DESKTOP);
    await browser.open(page, STATIONS);
    const reachable = await browser.evaluate<string[]>(
      `['[data-action="start-run"]', '#workflow-toggle', 'a[href$="/settings/pipeline"]'].filter((s) => document.querySelector(s))`,
    );
    assert.equal(reachable.length, 3, JSON.stringify(reachable));
  });

  for (const viewport of [DESKTOP, PHONE])
    test(`a selected station opens the stage panel on the first screen at ${viewport.name} size`, async () => {
      await browser.viewport(viewport);
      await browser.open(page, STATIONS);
      assert.equal(await browser.evaluate<number>(`document.querySelectorAll('.stage-panel').length`), 0);
      await browser.evaluate(
        `document.querySelector('.station[data-assets]:not([data-assets="0"]) [data-action="stage-pick"]').click()`,
      );
      await browser.until(
        `document.querySelector('.stage-panel .stage-here .pic img')`,
        "the pictures of the stage panel",
      );
      const panel = await browser.evaluate<{
        top: number;
        answers: string[];
        here: number;
        folds: string[];
        save: string;
        url: string;
      }>(`(() => {
        const panel = document.querySelector('.stage-panel');
        return {
          top: panel.getBoundingClientRect().top,
          answers: [...panel.querySelectorAll('[data-card] .stage-answer-q')].map((q) => q.textContent.trim()),
          here: panel.querySelectorAll('.stage-here a[href*="/activity?run="] .pic img').length,
          folds: [...panel.querySelectorAll('details > summary')].map((s) => s.textContent.trim()),
          save: panel.querySelector('.stage-save button')?.textContent.trim() ?? '',
          url: location.search,
        };
      })()`);
      assert.ok(panel.top < viewport.height - 120, `the panel starts at ${panel.top}px`);
      assert.deepEqual(panel.answers, ["What it does", "Where it runs", "Who decides", "Where it lands"]);
      assert.ok(panel.here > 0, "here now shows pictures");
      assert.deepEqual(panel.folds, ["Limits and routing", "For agents: file, command, route"]);
      assert.equal(panel.save, "Nothing to save yet");
      assert.match(panel.url, /[?&]stage=/);
      await browser.evaluate(`document.querySelector('.stage-panel [data-action="stage-close"]').click()`);
      await browser.until(
        `!document.querySelector('.stage-panel') && !location.search.includes('stage=')`,
        "a closed panel",
      );
    });

  test("removing a stage in Settings goes through a row menu named after the stage", async () => {
    await browser.viewport(DESKTOP);
    await browser.open(`${dashboard.base}/p/demo/settings/pipeline`, "document.querySelector('.pl-row')");
    const rows = await browser.evaluate<{ label: string; menu: string; remove: string; bare: number }[]>(`(() => {
      const visible = ${VISIBLE};
      return [...document.querySelectorAll('.pl-row')].map((row) => ({
        label: row.querySelector('.pl-name b').textContent.replace(/^\\d+\\. /, ''),
        menu: row.querySelector('details.row-menu > summary')?.getAttribute('aria-label') ?? '',
        remove: row.querySelector('details.row-menu [data-action="pipeline-remove"]')?.textContent.trim() ?? '',
        bare: [...row.querySelectorAll('[data-action="pipeline-remove"]')].filter(visible).length,
      }));
    })()`);
    assert.ok(rows.length > 0);
    for (const row of rows) {
      assert.equal(row.menu, `More for ${row.label}: move, duplicate, remove`);
      assert.equal(row.remove, `Remove ${row.label}`);
      assert.equal(row.bare, 0, `${row.label}: the remove action is hidden until its menu opens`);
    }
  });
});
