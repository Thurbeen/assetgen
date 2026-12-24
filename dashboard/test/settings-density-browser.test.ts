import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const ACCESS = "/p/orchard/settings/agents";
const ROWS = "document.querySelector('.pl-row')";
const SWITCHES = "document.querySelector('.access-row')";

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

describe("Settings Pipeline and Agents and access, as dense as the mock-up, in a browser", {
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
        command: ["true"],
        orchestration: true,
        templates: { sketcher: "sketch the first view", tidier: "tidy the folders" },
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

  for (const size of SIZES)
    test(`at ${size} Agents and access is a list of switches with its details behind folds`, async () => {
      await browser.viewport(viewport(size));
      await browser.open(`${base}${ACCESS}`, SWITCHES);
      const shown = await browser.evaluate<{
        rows: { name: string; checked: string | null }[];
        table: boolean;
        facts: boolean;
        writes: boolean;
        templates: string;
        folds: string[];
      }>(`(() => {
        const visible = (e) => !!e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
        return {
          rows: [...document.querySelectorAll('.access-row')].map((row) => ({
            name: row.querySelector('b')?.textContent.trim() ?? '',
            checked: row.querySelector('[role="switch"]')?.getAttribute('aria-checked') ?? null,
          })),
          table: visible(document.querySelector('.pf-table')),
          facts: visible(document.querySelector('.pf-facts')),
          writes: [...document.querySelectorAll('.pf-writes')].some(visible),
          templates: document.querySelector('.access-templates')?.textContent ?? '',
          folds: [...document.querySelectorAll('[data-settings-page="agents"] details > summary')].map((s) => s.textContent.trim()),
        };
      })()`);
      assert.deepEqual(shown.rows, [
        { name: "Fleet actions", checked: "true" },
        { name: "Terminal view", checked: "false" },
        { name: "Terminal typing", checked: "false" },
      ]);
      assert.equal(shown.table, false, "no table");
      assert.equal(shown.facts, false, "no fact cards at rest");
      assert.equal(shown.writes, false, "the file it writes sits behind a fold");
      assert.match(shown.templates, /2 templates/);
      assert.ok(
        shown.folds.some((f) => /^Who may act/.test(f)),
        shown.folds.join(" | "),
      );
      assert.ok(shown.folds.includes("For agents: file, command, route"), shown.folds.join(" | "));
      const counts = await browser.evaluate<{ controls: number; words: number; overflow: number }>(FIRST_SCREEN);
      assert.ok(counts.overflow <= 0, `the page is ${counts.overflow}px wider than its column`);
      assert.ok(counts.controls <= 7, `${counts.controls} controls on the first screen, at most 7`);
      assert.ok(counts.words <= 80, `${counts.words} words on the first screen, at most 80`);
    });

  test("Who may act holds the cap, the identities, the audit, the rate limit and the file", async () => {
    await browser.viewport(viewport("desktop"));
    await browser.open(`${base}${ACCESS}`, SWITCHES);
    await browser.evaluate(`document.querySelector('.access-who > summary').click()`);
    const text = await browser.evaluate<string>(`document.querySelector('.access-who').textContent`);
    for (const part of [
      /Agent cap/,
      /a machine over it is not rented for an agent/,
      /the dashboard secret/,
      /1000 actions a minute/,
      /dashboard\.json/,
      /backed up/,
    ])
      assert.match(text, part);
  });

  test("a switch turned on writes the config after the confirmation", async () => {
    await browser.viewport(viewport("desktop"));
    await browser.open(`${base}${ACCESS}`, SWITCHES);
    await browser.evaluate(`sessionStorage.setItem("thurcast-fleet-secret", ${JSON.stringify(SECRET)})`);
    await browser.evaluate(
      `document.querySelector('.access-row [role="switch"][data-switch="terminal_view"]').click()`,
    );
    await browser.until(`document.querySelector("dialog.fleet-dialog[open]")`, "the confirmation");
    await browser.evaluate(`document.querySelector('dialog.fleet-dialog[open] [value="ok"]').click()`);
    await browser.until(
      `document.querySelector('.access-row [role="switch"][data-switch="terminal_view"][aria-checked="true"]')`,
      "the switch to show on",
    );
    const written = JSON.parse(readFileSync(config, "utf8")) as { fleet: { terminal_view?: boolean } };
    assert.equal(written.fleet.terminal_view, true);
  });
});
