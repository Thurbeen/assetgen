import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { makeWorld } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const viewport = (name: string) => VIEWPORTS.find((v) => v.name === name) as Viewport;
const SIZES = ["desktop", "phone-360"];

const writeJson = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

const SECRET = "fixture-secret-for-settings-density";
const STAGES = "/p/orchard/settings/pipeline";
const ROWS = "document.querySelector('.pl-row')";

const FIRST_SCREEN = `(() => {
  const content = document.querySelector('.settings-content');
  const shown = (e) => {
    const s = getComputedStyle(e);
    const r = e.getBoundingClientRect();
    return s.visibility !== 'hidden' && s.display !== 'none' && r.width > 1 && r.height > 1 && r.bottom > 0 && r.top < innerHeight;
  };
  const controls = [...content.querySelectorAll('button, a[href], input, select, textarea, summary, [role=switch]')].filter(shown);
  const words = [...content.querySelectorAll('*')]
    .filter(shown)
    .flatMap((e) => [...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent))
    .join(' ').split(/\\s+/).filter((w) => /[\\p{L}\\p{N}]/u.test(w)).length;
  return {
    controls: controls.length,
    words,
    overflow: Math.max(document.documentElement.scrollWidth - innerWidth, content.scrollWidth - content.clientWidth),
  };
})()`;

describe("Settings Pipeline, as dense as the mock-up, in a browser", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let root: string;
  let config: string;
  let server: ChildProcess;
  let base: string;
  let browser: Browser;
  let stageCount = 0;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "thurcast-settings-density-"));
    config = join(root, "config", "dashboard.json");
    writeFileSync(join(root, "secret"), `${SECRET}\n`);
    writeJson(config, {
      title: "Fixture",
      projects: [{ id: "orchard", name: "Orchard", store: makeWorld().store }],
      fleet: {
        access: { secret_file: join(root, "secret") },
        actions_per_minute: 1000,
      },
    });
    ({ server, base } = await startDashboard(["--config", config], {
      env: { PATH: process.env.PATH ?? "", XDG_STATE_HOME: join(root, "state") },
    }));
    browser = await Browser.launch(chromium as string);
    const saved = (await (await fetch(`${base}/p/orchard/api/pipeline`)).json()) as {
      pipeline: { stages: unknown[] };
    };
    stageCount = saved.pipeline.stages.length;
  });

  after(async () => {
    await browser?.close();
    server?.kill();
    rmSync(root, { recursive: true, force: true });
  });

  for (const size of SIZES)
    test(`at ${size} the Stages tab at rest is one row per stage with Edit and a named row menu`, async () => {
      await browser.viewport(viewport(size));
      await browser.open(`${base}${STAGES}`, ROWS);
      const shown = await browser.evaluate<{
        rows: { edit: string; menu: string }[];
        panel: boolean;
        preview: boolean;
        intro: boolean;
        writes: boolean;
        palette: number;
        summary: string;
        head: string;
        save: string;
      }>(`(() => {
        const visible = (e) => !!e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
        return {
          rows: [...document.querySelectorAll('.pl-row')].map((row) => ({
            edit: row.querySelector('[data-action="pipeline-select"]')?.textContent.trim() ?? '',
            menu: row.querySelector('details.row-menu summary')?.getAttribute('aria-label') ?? '',
          })),
          panel: visible(document.querySelector('.pl-panel')),
          preview: visible(document.querySelector('.pl-preview')),
          intro: visible(document.querySelector('.pl-intro')),
          writes: [...document.querySelectorAll('.pf-writes')].some(visible),
          palette: [...document.querySelectorAll('[data-action^="pipeline-add"], #pipeline-template')].filter(visible).length,
          summary: document.querySelector('.pl-summary')?.textContent.trim() ?? '',
          head: document.querySelector('.settings-page-head')?.textContent ?? '',
          save: document.querySelector('.settings-page-head [data-action="pipeline-save"]')?.textContent.trim() ?? '',
        };
      })()`);
      assert.equal(shown.rows.length, stageCount);
      for (const row of shown.rows) {
        assert.equal(row.edit, "Edit");
        assert.match(row.menu, /^More for .+: move, duplicate, remove$/);
      }
      assert.equal(shown.panel, false, "no stage panel at rest");
      assert.equal(shown.preview, false, "no board preview strip");
      assert.equal(shown.intro, false, "no intro paragraph");
      assert.equal(shown.writes, false, "the file it writes sits behind For agents");
      assert.equal(shown.palette, 0, "Add a stage and the templates sit behind their disclosures");
      assert.match(shown.summary, new RegExp(`· ${stageCount} stages$`));
      assert.equal(shown.save, "Nothing to save yet");
      const counts = await browser.evaluate<{ controls: number; words: number; overflow: number }>(FIRST_SCREEN);
      assert.ok(counts.overflow <= 0, `the page is ${counts.overflow}px wider than its column`);
      assert.ok(
        counts.controls <= 2 * stageCount + 6,
        `${counts.controls} controls on the first screen, at most ${2 * stageCount + 6}`,
      );
    });

  test("Edit opens the stage's panel, and Close puts it away", async () => {
    await browser.viewport(viewport("desktop"));
    await browser.open(`${base}${STAGES}`, ROWS);
    const stage = await browser.evaluate<string>(`document.querySelectorAll('.pl-row')[1].dataset.stage`);
    await browser.evaluate(
      `document.querySelectorAll('.pl-row')[1].querySelector('[data-action="pipeline-select"]').click()`,
    );
    await browser.until(`document.querySelector('.pl-panel [data-pipeline-field="label"]')`, "the stage panel");
    assert.equal(
      await browser.evaluate<string>(`document.querySelector('.pl-row.is-selected')?.dataset.stage ?? ''`),
      stage,
    );
    await browser.evaluate(`document.querySelector('.pl-panel [data-action="pipeline-close"]').click()`);
    await browser.until(`!document.querySelector('.pl-panel')`, "the panel to close");
    assert.equal(
      await browser.evaluate<string>(
        `document.activeElement?.closest('.pl-row')?.dataset.stage + ' ' + document.activeElement?.dataset.action`,
      ),
      `${stage} pipeline-select`,
      "focus goes back to the row's Edit",
    );
  });

  test("Add a stage opens a list of step kinds, and a new stage opens in its panel", async () => {
    await browser.viewport(viewport("desktop"));
    await browser.open(`${base}${STAGES}`, ROWS);
    await browser.evaluate(`document.querySelector('.pl-add > summary').click()`);
    await browser.until(`document.querySelector('.pl-add[open] [data-action="pipeline-add-gate"]')`, "the list");
    await browser.evaluate(`document.querySelector('.pl-add [data-action="pipeline-add-gate"]').click()`);
    await browser.until(`document.querySelector('.pl-panel')`, "the new stage's panel");
    assert.equal(await browser.evaluate<number>(`document.querySelectorAll('.pl-row').length`), stageCount + 1);
    assert.equal(
      await browser.evaluate<string>(`document.querySelector('[data-action="pipeline-save"]').textContent.trim()`),
      "Save pipeline",
    );
    await browser.evaluate(`document.querySelector('[data-action="pipeline-revert"]').click()`);
  });
});
