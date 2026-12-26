import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { addBatch, batch, makeWorld, stage } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();

const writeJson = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

type Stage = { id: string; label: string; kind: string; step_kind?: string; board?: boolean; steps: string[] };
type Drawn = { label: string; icon: string };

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
      label: stage.steps.join(),
      icon: stage.kind === "gate" ? "shield-check" : stage.step_kind ? (ICONS[stage.step_kind] as string) : "workflow",
    }));

const DRAWN = `[...document.querySelectorAll('.workflow-simple .station')].map((cell) => ({
  label: (cell.querySelector('.row-label')?.textContent ?? '').trim(),
  icon: (cell.querySelector('svg.stage-ic use')?.getAttribute('href') ?? '').split('#')[1] ?? '',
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
    const sketched = [stage("preview"), stage("polish", { needs: ["preview"], placement: "cpu" })];
    assert.equal(addBatch(world, batch(world, "drafts", ["pear"], sketched)).code, 0);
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

  test("a stage renamed or added in Settings gives its icon to the steps that batches run, not its name", async () => {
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
    const want = expected(
      saved.pipeline.stages.filter(({ kind, steps }) => kind !== "gate" && /^(preview|polish)$/.test(steps.join())),
    );
    const names = saved.pipeline.stages.map(({ label }) => label);
    assert.ok(names.includes("Quick sketches") && names.includes("Texture generator"), "both were saved");

    await browser.open(`${base}/p/orchard/workflow`, "document.querySelector('.workflow-simple .station')");
    assert.deepEqual(await browser.evaluate<Drawn[]>(DRAWN), want);
  });

  test("a station says where its step runs", async () => {
    await browser.open(`${base}/p/orchard/workflow`, "document.querySelector('.workflow-simple .station')");
    assert.deepEqual(
      await browser.evaluate<string[]>(
        `[...document.querySelectorAll('.station .row-meta')].map((meta) => meta.textContent)`,
      ),
      ["this machine", "this machine's CPU"],
    );
  });
});
