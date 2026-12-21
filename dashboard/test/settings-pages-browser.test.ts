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

const writeJson = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

type Stage = Record<string, unknown> & { id: string };
type Saved = { version: number; pipeline: { stages: Stage[] } };

const PAGES = [
  { path: "/settings/step-kinds", label: "Step kinds" },
  { path: "/settings/compute", label: "Compute" },
  { path: "/settings/gates", label: "Gates" },
];

const SECTIONS = [
  "Pipeline",
  "Step kinds",
  "Compute",
  "GPU rental",
  "Gates",
  "Storage",
  "Limits and routing",
  "Projects",
  "Agents and access",
  "Style",
];

const ROWS = "document.querySelector('.pf-row')";

describe("one settings page per pipeline concern, in a browser", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let root: string;
  let store: string;
  let base: string;
  let server: ChildProcess;
  let browser: Browser;

  const saved = async () => (await (await fetch(`${base}/p/orchard/api/pipeline`)).json()) as Saved;
  const stageOf = async (id: string) => (await saved()).pipeline.stages.find((stage) => stage.id === id);

  const setField = (stage: string, field: string, value: string) =>
    browser.evaluate(`(() => {
      const input = document.querySelector('.pf-row[data-stage="${stage}"] [data-pipeline-field="${field}"]');
      input.value = ${JSON.stringify(value)};
      input.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);

  const saveAndWait = async (before: number) => {
    await browser.evaluate(`document.querySelector('[data-action="pipeline-save"]').click()`);
    for (let tries = 0; tries < 50; tries++) {
      if ((await saved()).version > before) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.fail("the page did not save a new pipeline version");
  };

  const pipelinePageValue = async (stage: string, field: string) => {
    await browser.open(`${base}/p/orchard/settings/pipeline`, "document.querySelector('.pl-row')");
    return browser.evaluate<string>(`(() => {
      document.querySelector('.pl-row[data-stage="${stage}"] [data-action="pipeline-select"]').click();
      const el = document.querySelector('.pl-panel [data-pipeline-field="${field}"]:checked') ?? document.querySelector('.pl-panel [data-pipeline-field="${field}"]');
      return el?.value ?? "";
    })()`);
  };

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "thurcast-settings-pages-"));
    store = makeWorld().store;
    const config = join(root, "config", "dashboard.json");
    writeJson(config, {
      title: "Fixture",
      projects: [{ id: "orchard", name: "Orchard", store }],
    });
    ({ server, base } = await startDashboard(["--config", config], {
      env: { PATH: process.env.PATH ?? "", XDG_STATE_HOME: join(root, "state") },
    }));
    browser = await Browser.launch(chromium as string);
    await browser.viewport(VIEWPORTS.find((v) => v.name === "desktop") as Viewport);
  });

  after(async () => {
    await browser?.close();
    server?.kill();
    rmSync(root, { recursive: true, force: true });
  });

  for (const page of PAGES)
    test(`${page.path} opens its own page and shows its file, command and route`, async () => {
      await browser.open(`${base}/p/orchard${page.path}`, ROWS);
      const shown = await browser.evaluate<{ title: string; current: string; heading: string; access: string }>(`({
        title: document.title,
        current: document.querySelector('.settings-nav [aria-current="page"]')?.getAttribute('href') ?? '',
        heading: document.querySelector('.pf-page h2')?.textContent ?? '',
        access: document.querySelector('.pf-access')?.textContent ?? '',
      })`);
      assert.match(shown.title, new RegExp(` · ${page.label}$`));
      assert.equal(shown.current, `/p/orchard${page.path}`);
      assert.match(shown.heading, new RegExp(page.label));
      assert.ok(shown.access.includes(join(store, "_pipeline", "pipeline.json")), shown.access);
      assert.match(shown.access, /thurcast pipeline save pipeline\.json --project 'orchard'/);
      assert.match(shown.access, /POST \/p\/orchard\/api\/pipeline/);
      const unnamed = await browser.evaluate<string[]>(
        `[...document.querySelectorAll('.pf-row select, .pf-row input')].filter((el) => !el.getAttribute('aria-label')?.trim()).map((el) => el.dataset.pipelineField)`,
      );
      assert.deepEqual(unnamed, [], "every control names its field and its stage");
    });

  test("the Settings section list links every concern, each to its own place", async () => {
    await browser.open(`${base}/p/orchard/settings/compute`, ROWS);
    const links = await browser.evaluate<{ label: string; href: string }[]>(
      `[...document.querySelectorAll('.settings-nav a')].map((a) => ({ label: a.textContent.trim(), href: a.getAttribute('href') }))`,
    );
    assert.deepEqual(
      links.map((link) => link.label),
      SECTIONS,
    );
    for (const page of PAGES)
      assert.equal(links.find((link) => link.label === page.label)?.href, `/p/orchard${page.path}`);
    assert.equal(new Set(links.map((link) => link.href)).size, SECTIONS.length);
  });

  test("Step kinds saves each stage's step kind as a new version that the Pipeline page shows", async () => {
    const before = (await saved()).version;
    await browser.open(`${base}/p/orchard/settings/step-kinds`, ROWS);
    await setField("cutout", "step_kind", "retopology");
    await saveAndWait(before);
    assert.equal((await stageOf("cutout"))?.step_kind, "retopology");
    assert.equal(await pipelinePageValue("cutout", "step_kind"), "retopology");
  });

  test("Compute saves a stage's place, GPU and worker as a new version that the Pipeline page shows", async () => {
    const before = (await saved()).version;
    await browser.open(`${base}/p/orchard/settings/compute`, ROWS);
    await setField("batch-a", "place", "local-gpu");
    await setField("batch-a", "gpu", "desk-gpu");
    await setField("batch-a", "worker", "tidy-worker");
    await setField("finish", "place", "local-cpu");
    assert.equal(
      await browser.evaluate<boolean>(
        `document.querySelector('.pf-row[data-stage="finish"] [data-pipeline-field="gpu"]').disabled`,
      ),
      true,
      "a GPU name only belongs to a stage on the local GPU",
    );
    await saveAndWait(before);
    const batch = await stageOf("batch-a");
    assert.deepEqual([batch?.place, batch?.gpu, batch?.worker], ["local-gpu", "desk-gpu", "tidy-worker"]);
    assert.equal((await stageOf("finish"))?.place, "local-cpu");
    assert.equal(await pipelinePageValue("batch-a", "gpu"), "desk-gpu");
    assert.equal(await pipelinePageValue("finish", "place"), "local-cpu");
  });

  test("Compute says a stage on a rented GPU waits while rentals are off", async () => {
    await browser.open(`${base}/p/orchard/settings/compute`, ROWS);
    const shown = await browser.evaluate<{ option: string; rented: string; local: string }>(`(() => {
      const row = (id) => document.querySelector('.pf-row[data-stage="' + id + '"]');
      return {
        option: row("batch-b").querySelector('[data-pipeline-field="place"] option[value="rented-gpu"]').textContent,
        rented: row("batch-b").textContent,
        local: row("cutout").textContent,
      };
    })()`);
    assert.match(shown.option, /off/i);
    assert.match(shown.rented, /Rentals are off, so this stage waits/);
    assert.doesNotMatch(shown.local, /Rentals are off/);
  });

  test("Gates lists only the gates and saves who decides and what they review", async () => {
    const before = (await saved()).version;
    await browser.open(`${base}/p/orchard/settings/gates`, ROWS);
    const gates = (await saved()).pipeline.stages.filter((stage) => stage.kind === "gate").map((stage) => stage.id);
    assert.deepEqual(
      await browser.evaluate<string[]>(`[...document.querySelectorAll('.pf-row')].map((row) => row.dataset.stage)`),
      gates,
    );
    await setField("gate-2", "decides", "agent");
    await setField("gate-2", "reviews", "the cut-out silhouettes");
    await saveAndWait(before);
    const gate = await stageOf("gate-2");
    assert.deepEqual([gate?.decides, gate?.reviews], ["agent", "the cut-out silhouettes"]);
    assert.equal(await pipelinePageValue("gate-2", "decides"), "agent");
  });
});
