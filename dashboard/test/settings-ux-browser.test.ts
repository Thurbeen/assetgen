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

const writeJson = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

const READ_ONLY = "/p/lantern/settings/pipeline";
const EDITABLE = "/p/orchard/settings/pipeline";
const ROWS = "document.querySelector('.pl-row')";
const STAGE_IDS = `[...document.querySelectorAll('.pl-row')].map((row) => row.dataset.stage)`;
const selectRow = (id: string) =>
  `document.querySelector('.pl-row[data-stage="${id}"] [data-action="pipeline-select"]').click()`;

type Saved = { version: number; pipeline: { stages: { id: string }[] } };

describe("the settings pages in a browser", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let root: string;
  let base: string;
  let server: ChildProcess;
  let browser: Browser;
  let original: unknown;

  const saved = async () => {
    const res = await fetch(`${base}/p/orchard/api/pipeline`);
    return (await res.json()) as Saved;
  };

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "thurcast-settings-ux-"));
    writeJson(join(root, "lantern-store", "moss-lamp", "manifest.json"), {});
    const world = makeWorld();
    const config = join(root, "config", "dashboard.json");
    writeJson(config, {
      title: "Fixture",
      projects: [
        { id: "lantern", name: "Lantern", store: join(root, "lantern-store") },
        { id: "orchard", name: "Orchard", store: world.store },
      ],
    });
    ({ server, base } = await startDashboard(["--config", config], {
      env: { PATH: process.env.PATH ?? "", XDG_STATE_HOME: join(root, "state") },
    }));
    original = (await saved()).pipeline;
    browser = await Browser.launch(chromium as string);
    await browser.viewport(viewport("desktop"));
  });

  after(async () => {
    await browser?.close();
    server?.kill();
    rmSync(root, { recursive: true, force: true });
  });

  test("a read-only store disables every field and Save, and says in one line how to make it editable", async () => {
    await browser.viewport(viewport("desktop"));
    await browser.open(`${base}${READ_ONLY}`, ROWS);
    const report = await browser.evaluate<{ enabled: string[]; save: boolean; lock: string; locked: boolean }>(`(() => {
      const editor = document.querySelector('.pipeline-editor');
      const enabled = [...editor.querySelectorAll('input, select, textarea')]
        .filter((el) => !el.disabled)
        .map((el) => el.outerHTML.slice(0, 80));
      const mutating = [...editor.querySelectorAll('button[data-action]')]
        .filter((b) => !['pipeline-select', 'capability-copy', 'capability-door'].includes(b.dataset.action) && !b.disabled)
        .map((b) => b.dataset.action);
      return {
        enabled: enabled.concat(mutating),
        save: document.querySelector('[data-action="pipeline-save"]').disabled,
        lock: document.querySelector('.pl-lock')?.textContent ?? '',
        locked: editor.classList.contains('is-read-only'),
      };
    })()`);
    assert.deepEqual(report.enabled, []);
    assert.equal(report.save, true);
    assert.equal(report.locked, true);
    assert.match(report.lock, /read-only/i);
    assert.match(report.lock, /Storage/);
    assert.equal(
      await browser.evaluate<number>(
        `[...document.querySelectorAll('[draggable="true"], .pl-grip:not([aria-disabled="true"])')].length`,
      ),
      0,
      "nothing can be dragged in a read-only store",
    );
  });

  test("a read-only store disables every choice on the concern pages", async () => {
    for (const page of ["step-kinds", "compute", "gates", "storage", "limits"]) {
      await browser.open(`${base}${READ_ONLY.replace("/pipeline", `/${page}`)}`, `document.querySelector('.pf-row')`);
      assert.deepEqual(
        await browser.evaluate<string[]>(
          `[...document.querySelectorAll('.pf-page :is(input, select, [data-action="pipeline-pick"])')].filter((el) => !el.disabled).map((el) => el.outerHTML.slice(0, 80))`,
        ),
        [],
        page,
      );
    }
  });

  test("every stage row action sits in a menu named after its stage, with its own words and a drawn icon", async () => {
    await browser.open(`${base}${EDITABLE}`, ROWS);
    const bad = await browser.evaluate<string[]>(`[...document.querySelectorAll('.pl-row .pl-order button')]
      .filter((b) => !b.textContent.trim() || !b.closest('details.row-menu') || !b.querySelector('svg.ic use'))
      .map((b) => b.outerHTML.slice(0, 120))`);
    assert.deepEqual(bad, []);
    assert.ok(await browser.evaluate<number>(`document.querySelectorAll('.pl-row .pl-order button').length`));
  });

  test("no select cuts its text at 1440x900, on any stage or settings page", async () => {
    await browser.viewport(viewport("desktop"));
    const clipped = `[...document.querySelectorAll('select')].filter((s) => s.offsetParent).flatMap((s) => {
      const ctx = document.createElement('canvas').getContext('2d');
      const style = getComputedStyle(s);
      ctx.font = style.font;
      const text = s.selectedOptions[0]?.textContent ?? '';
      const room = s.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 20;
      return ctx.measureText(text).width > room ? [text] : [];
    })`;
    await browser.open(`${base}${EDITABLE}`, ROWS);
    const ids = await browser.evaluate<string[]>(STAGE_IDS);
    const cut: string[] = [];
    for (const id of ids) {
      await browser.evaluate(selectRow(id));
      await browser.evaluate(`document.querySelectorAll('details.pl-advanced').forEach((d) => { d.open = true; })`);
      cut.push(...(await browser.evaluate<string[]>(clipped)));
    }
    await browser.open(`${base}/p/orchard/settings`, `document.querySelector('.settings-nav [aria-current="page"]')`);
    cut.push(...(await browser.evaluate<string[]>(clipped)));
    assert.deepEqual(cut, []);
  });

  test("the stage form shows What, Where it runs, Who checks and Where outputs go, with Advanced folded", async () => {
    await browser.open(`${base}${EDITABLE}`, ROWS);
    const ids = await browser.evaluate<string[]>(STAGE_IDS);
    await browser.evaluate(selectRow(ids[0] as string));
    const groups = await browser.evaluate<string[]>(
      `[...document.querySelectorAll('.pl-panel .pl-group > legend, .pl-panel .pl-group > h3')].map((h) => h.textContent.trim())`,
    );
    assert.deepEqual(groups.slice(0, 4), ["What", "Where it runs", "Who checks", "Where outputs go"]);
    const advanced = await browser.evaluate<{ open: boolean; fields: string[] }>(`(() => {
      const d = document.querySelector('.pl-panel details.pl-advanced');
      return { open: d.open, fields: [...d.querySelectorAll('[data-pipeline-field]')].map((f) => f.dataset.pipelineField) };
    })()`);
    assert.equal(advanced.open, false);
    for (const field of ["id", "worker", "model", "tries", "keep", "timeout_min"])
      assert.ok(advanced.fields.includes(field), field);
    assert.match(
      await browser.evaluate<string>(`document.querySelector('.pl-compute [data-place="rented-gpu"]').textContent`),
      /off/i,
      "rented compute says it is off while rentals are off",
    );
  });

  test("a value changed and changed back leaves nothing to save", async () => {
    await browser.viewport(viewport("desktop"));
    await browser.open(`${base}${EDITABLE}`, ROWS);
    const [stage] = await browser.evaluate<string[]>(STAGE_IDS);
    await browser.evaluate(
      `document.querySelector('.pl-row[data-stage="${stage}"] [data-action="pipeline-select"]').click()`,
    );
    const setLabel = (value: string) =>
      browser.evaluate(`(() => {
        const input = document.querySelector('.pl-panel [data-pipeline-field="label"]');
        input.value = ${JSON.stringify(value)};
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
      })()`);
    const original = await browser.evaluate<string>(
      `document.querySelector('.pl-panel [data-pipeline-field="label"]').value`,
    );
    await setLabel(`${original} again`);
    await browser.until(`document.querySelector('.pl-unsaved')`, "the change to show as unsaved");
    await setLabel(original);
    await browser.until(`!document.querySelector('.pl-unsaved')`, "nothing left to save");
  });

  test("a stage moved by keyboard and one moved by drag save the same order", async () => {
    await browser.viewport(viewport("desktop"));
    await browser.open(`${base}${EDITABLE}`, ROWS);
    const start = await browser.evaluate<string[]>(STAGE_IDS);
    const first = start[2] as string;
    await browser.evaluate(`(() => {
      document.querySelector('.pl-row[data-stage="${first}"] details.row-menu').open = true;
      document.querySelector('.pl-row[data-stage="${first}"] [data-action="pipeline-down"]').focus();
    })()`);
    await browser.key("Enter");
    await browser.evaluate(`document.querySelector('[data-action="pipeline-save"]').click()`);
    await browser.until(`!document.querySelector('.pl-unsaved')`, "the keyboard move to save");
    const byKeyboard = (await saved()).pipeline.stages.map((s) => s.id);
    assert.notDeepEqual(byKeyboard, start);

    const reset = await fetch(`${base}/p/orchard/api/pipeline`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ pipeline: original, base: (await saved()).version }),
    });
    assert.equal(reset.status, 200);

    await browser.viewport(viewport("phone-390"));
    await browser.open(`${base}${EDITABLE}`, ROWS);
    assert.deepEqual(await browser.evaluate<string[]>(STAGE_IDS), start);
    const points = await browser.evaluate<{ from: { x: number; y: number }; to: { x: number; y: number } }>(`(() => {
      const grip = document.querySelector('.pl-row[data-stage="${first}"] .pl-grip');
      grip.scrollIntoView({ block: 'center' });
      const g = grip.getBoundingClientRect();
      const next = document.querySelector('.pl-row[data-stage="${start[3]}"]').getBoundingClientRect();
      return { from: { x: g.left + g.width / 2, y: g.top + g.height / 2 }, to: { x: g.left + g.width / 2, y: next.bottom - 4 } };
    })()`);
    await browser.drag(points.from, points.to);
    assert.deepEqual(await browser.evaluate<string[]>(STAGE_IDS), byKeyboard);
    await browser.evaluate(`document.querySelector('[data-action="pipeline-save"]').click()`);
    await browser.until(`!document.querySelector('.pl-unsaved')`, "the dragged move to save");
    assert.deepEqual(
      (await saved()).pipeline.stages.map((s) => s.id),
      byKeyboard,
    );
  });

  test("at 390x844 the editor and its form sit in one column with nothing wider than the screen", async () => {
    await browser.viewport(viewport("phone-390"));
    await browser.open(`${base}${EDITABLE}`, ROWS);
    const layout = await browser.evaluate<{ overflow: number; list: number; panel: number; below: boolean }>(`(() => {
      const list = document.querySelector('.pl-list').getBoundingClientRect();
      const panel = document.querySelector('.pl-panel').getBoundingClientRect();
      return {
        overflow: document.documentElement.scrollWidth - innerWidth,
        list: Math.round(list.left),
        panel: Math.round(panel.left),
        below: panel.top >= list.bottom - 1,
      };
    })()`);
    assert.ok(layout.overflow <= 0, `the page is ${layout.overflow}px wider than the screen`);
    assert.equal(layout.panel, layout.list);
    assert.equal(layout.below, true);
  });

  test("Settings has one section list and no second Settings button", async () => {
    await browser.viewport(viewport("desktop"));
    await browser.open(`${base}/p/orchard/settings`, `document.querySelector('.settings-nav [aria-current="page"]')`);
    const sections = await browser.evaluate<string[]>(
      `[...document.querySelectorAll('.settings-nav a b')].map((b) => b.textContent.trim())`,
    );
    assert.deepEqual(sections, [
      "Pipeline",
      "Step kinds",
      "Compute",
      "Gates",
      "Storage",
      "Limits and routing",
      "Style",
      "GPU rental",
      "Projects",
      "Agents and access",
    ]);
    assert.equal(
      await browser.evaluate<number>(
        `[...document.querySelectorAll('main a, main button')].filter((el) => el.textContent.trim() === 'Settings').length`,
      ),
      0,
    );
    await browser.open(`${base}${EDITABLE}`, ROWS);
    assert.equal(
      await browser.evaluate<string>(
        `document.querySelector('.settings-nav [aria-current="page"] b')?.textContent.trim()`,
      ),
      "Pipeline",
    );
  });
});
