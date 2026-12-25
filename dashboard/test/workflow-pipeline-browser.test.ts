import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { makeWorld } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();

const writeJson = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

type Stage = { id: string; label: string; kind: string; step_kind?: string; board?: boolean };
type Drawn = { label: string; icon: string; gate: boolean };

const ICONS: Record<string, string> = {
  "image-generator": "image",
  "3d-generator": "box",
  "texture-generator": "paintbrush",
  cutout: "scissors",
  retopology: "grid-3x3",
  bake: "flame",
  rig: "bone",
  review: "scan-eye",
};

const expected = (stages: Stage[]): Drawn[] =>
  stages
    .filter((stage) => stage.board !== false)
    .map((stage) => ({
      label: stage.label,
      icon: stage.kind === "gate" ? "shield-check" : stage.step_kind ? (ICONS[stage.step_kind] as string) : "workflow",
      gate: stage.kind === "gate",
    }));

const drawn = (cells: string, label: string) => `[...document.querySelectorAll('${cells}')].map((cell) => ({
  label: (cell.querySelector('${label}')?.textContent ?? '').trim(),
  icon: (cell.querySelector('svg.stage-ic use')?.getAttribute('href') ?? '').split('#')[1] ?? '',
  gate: cell.classList.contains('is-gate'),
}))`;

describe("every page draws the configured pipeline", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let root: string;
  let base: string;
  let server: ChildProcess;
  let browser: Browser;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "thurcast-workflow-pipeline-"));
    const world = makeWorld();
    const config = join(root, "config", "dashboard.json");
    writeJson(config, { title: "Fixture", projects: [{ id: "orchard", name: "Orchard", store: world.store }] });
    ({ server, base } = await startDashboard(["--config", config], {
      env: { PATH: process.env.PATH ?? "", XDG_STATE_HOME: join(root, "state") },
    }));
    browser = await Browser.launch(chromium as string);
    await browser.viewport(VIEWPORTS[0] as (typeof VIEWPORTS)[number]);
  });

  after(async () => {
    await browser?.close();
    server?.kill();
    rmSync(root, { recursive: true, force: true });
  });

  test("a stage added, renamed, re-kinded and a gate moved in Settings show the same on the Pipeline page", async () => {
    await browser.open(`${base}/p/orchard/settings/pipeline`, "document.querySelector('.pl-row')");
    const edit = (stage: string, field: string, value: string) =>
      browser.evaluate(`(() => {
        document.querySelector('.pl-row[data-stage="${stage}"] [data-action="pipeline-select"]').click();
        const radio = document.querySelector('[data-pipeline-field="${field}"][value="${value}"]');
        const input = radio ?? document.querySelector('[data-pipeline-field="${field}"]');
        if (radio) radio.checked = true;
        else input.value = ${JSON.stringify(value)};
        input.dispatchEvent(new Event("change", { bubbles: true }));
      })()`);
    await edit("previews", "label", "Quick sketches");
    await edit("cutout", "step_kind", "bake");
    await browser.evaluate(
      `document.querySelector('.pl-row[data-stage="gate-2"] [data-action="pipeline-down"]').click()`,
    );
    await browser.evaluate(
      `document.querySelector('[data-action="pipeline-add-run"][data-step-kind="texture-generator"]').click()`,
    );
    await browser.evaluate(`(() => {
      document.getElementById('pipeline-new-step').value = 'polish';
      document.querySelector('[data-action="pipeline-step-add"]').click();
    })()`);
    await browser.until(
      `document.querySelector('.pl-savebar-text').textContent.trim() === 'Unsaved changes'`,
      "the edits to pass the check",
    );
    await browser.evaluate(`document.querySelector('[data-action="pipeline-save"]').click()`);
    await browser.until(`!document.querySelector('.pl-unsaved')`, "the save");

    const saved = (await (await fetch(`${base}/p/orchard/api/pipeline`)).json()) as { pipeline: { stages: Stage[] } };
    const want = expected(saved.pipeline.stages);
    assert.equal(want[0]?.label, "Quick sketches");
    assert.ok(want.some((stage) => stage.label === "Texture generator"));

    await browser.open(`${base}/p/orchard/workflow`, "document.querySelector('.workflow-simple [data-row]')");
    assert.deepEqual(await browser.evaluate<Drawn[]>(drawn(".workflow-simple [data-row]", ".row-label")), want);
  });

  test("the Pipeline page opened from Settings after a save draws the saved stages with no live update", async () => {
    await browser.send("Network.enable");
    await browser.send("Network.setBlockedURLs", { urls: ["*/events"] });
    try {
      await browser.open(`${base}/p/orchard/settings/pipeline`, "document.querySelector('.pl-row')");
      await browser.evaluate(
        `document.querySelector('.pl-row[data-stage="gate-1"] [data-action="pipeline-down"]').click()`,
      );
      await browser.until(
        `document.querySelector('.pl-savebar-text')?.textContent.trim() === 'Unsaved changes'`,
        "the edit to pass the check",
      );
      await browser.evaluate(`document.querySelector('[data-action="pipeline-save"]').click()`);
      await browser.until(`!document.querySelector('.pl-unsaved')`, "the save");
      const saved = (await (await fetch(`${base}/p/orchard/api/pipeline`)).json()) as { pipeline: { stages: Stage[] } };
      await browser.evaluate(`document.querySelector('a[data-nav][href="/p/orchard/pipeline"]').click()`);
      await browser.until(`document.querySelector('.workflow-simple [data-row]')`, "the track");
      await browser.until(
        `performance.getEntriesByType('resource').some(({ name }) => name.endsWith('/workflow/graph?short'))`,
        "the pictures of the track",
      );
      assert.deepEqual(
        await browser.evaluate<Drawn[]>(drawn(".workflow-simple [data-row]", ".row-label")),
        expected(saved.pipeline.stages),
      );
    } finally {
      await browser.send("Network.setBlockedURLs", { urls: [] });
    }
  });

  test("the workflow page names each stage's compute, gate and storage", async () => {
    await browser.open(`${base}/p/orchard/workflow`, "document.querySelector('.workflow-simple [data-row]')");
    const meta = await browser.evaluate<Record<string, string>>(
      `Object.fromEntries([...document.querySelectorAll('.workflow-simple [data-row]')].map((row) => [row.dataset.row, row.querySelector('.row-meta')?.textContent ?? '']))`,
    );
    assert.match(meta["gate-1"] ?? "", /owner/);
    assert.match(meta["batch-a"] ?? "", /rented GPU/);
  });
});
