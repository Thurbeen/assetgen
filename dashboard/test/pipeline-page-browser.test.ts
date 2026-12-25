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
type Coral = { control: boolean; tile: string; text: string };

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
    .map((e) => ({ control: e.matches("a, button, summary, input"), tile: e.dataset.tile ?? "", text: e.textContent.trim() }));
})()`;

describe("the Pipeline page: one main action, and the stages edited in Settings", {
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

  test("the Waiting for you tile is the one coral control while something waits", async () => {
    for (const viewport of [DESKTOP, PHONE]) {
      await browser.viewport(viewport);
      await browser.open(page, "document.querySelector('.path-batch')");
      const coral = await browser.evaluate<Coral[]>(CORAL);
      assert.deepEqual(
        coral.map(({ control, tile }) => [control, tile]),
        [[true, "waiting"]],
        viewport.name,
      );
    }
  });

  test("with nothing waiting, Start a run is the one coral control", async () => {
    await browser.viewport(DESKTOP);
    await browser.open(`${dashboard.base}/p/quiet/pipeline`, "document.querySelector('.path-tiles')");
    const coral = await browser.evaluate<Coral[]>(CORAL);
    assert.deepEqual(
      coral.map(({ control, text }) => [control, text]),
      [[true, "Start a run"]],
    );
  });

  test("Start a run and Edit stages are in the header, and the removed controls are gone", async () => {
    await browser.viewport(DESKTOP);
    await browser.open(page, "document.querySelector('.path-batch')");
    const tools = await browser.evaluate<string>(`document.querySelector('.workflow-tools').innerText`);
    assert.match(tools, /Edit stages/);
    assert.match(tools, /Start a run/);
    const text = await browser.evaluate<string>(`document.querySelector('main').innerText`);
    assert.doesNotMatch(text, /Show steps|Your next decision|Finished/);
  });

  test("a version saved elsewhere while the Pipeline page is open is the one Settings edits", async () => {
    const api = `${dashboard.base}/p/quiet/api/pipeline`;
    await browser.viewport(DESKTOP);
    await browser.open(`${dashboard.base}/p/quiet/pipeline`, "document.querySelector('.recipe')");
    const saved = (await (await fetch(api)).json()) as { version: number; pipeline: { stages: { label: string }[] } };
    const [first] = saved.pipeline.stages;
    assert.ok(first);
    first.label = "Quick sketches";
    const res = await fetch(api, {
      method: "POST",
      headers: { "content-type": "application/json", origin: dashboard.base },
      body: JSON.stringify({ pipeline: saved.pipeline, base: saved.version }),
    });
    assert.equal(res.status, 200, await res.text());
    await browser.until(
      `document.querySelector('.recipe').textContent.includes("Quick sketches")`,
      "the version saved elsewhere",
      20_000,
    );
    await browser.evaluate(`document.querySelector('.workflow-tools a[href$="/settings/pipeline"]').click()`);
    await browser.until(`document.querySelector('.pl-name b')?.textContent.includes("Quick sketches")`, "its editor");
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
