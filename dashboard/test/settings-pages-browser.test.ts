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
  { path: "/settings/storage", label: "Storage" },
  { path: "/settings/limits", label: "Limits and routing" },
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
const SECRET = "fixture-secret-for-settings-pages";
const VISIBLE_DIALOG = `document.querySelector("dialog.fleet-dialog[open]")`;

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
    writeFileSync(join(root, "secret"), `${SECRET}\n`);
    writeJson(config, {
      title: "Fixture",
      projects: [{ id: "orchard", name: "Orchard", store }],
      fleet: { command: ["true"], access: { secret_file: join(root, "secret") }, actions_per_minute: 1000 },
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
    await browser.open(`${base}/p/orchard/settings`, `document.querySelector('.settings-card')`);
    assert.deepEqual(
      await browser.evaluate<string[]>(
        `[...document.querySelectorAll('.settings-nav [aria-current="page"]')].map((a) => a.textContent.trim())`,
      ),
      ["GPU rental"],
      "/settings holds the rental and project cards, so Storage is not its current entry",
    );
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

  test("Storage shows the project's folders and saves where each stage writes", async () => {
    const before = (await saved()).version;
    await browser.open(`${base}/p/orchard/settings/storage`, ROWS);
    assert.equal(
      await browser.evaluate<string>(`document.querySelector('.roots-project .roots-path')?.textContent ?? ''`),
      store,
    );
    await setField("cutout", "storage", "bulk");
    await saveAndWait(before);
    assert.equal((await stageOf("cutout"))?.storage, "bulk");
    assert.equal(await pipelinePageValue("cutout", "storage"), "bulk");
  });

  test("changing a folder on Storage keeps the stage edits not saved yet", async () => {
    await browser.open(`${base}/p/orchard/settings/storage`, ROWS);
    await browser.evaluate(`sessionStorage.setItem("thurcast-fleet-secret", ${JSON.stringify(SECRET)})`);
    await setField("batch-b", "storage", "store");
    const target = join(root, "orchard-bulk");
    await browser.evaluate(`document.querySelector('[data-action="settings-root"][data-field="bulk"]').click()`);
    await browser.until(`${VISIBLE_DIALOG}?.querySelector('input[name="path"]')`, "the folder dialog");
    await browser.evaluate(`(() => {
      ${VISIBLE_DIALOG}.querySelector('input[name="path"]').value = ${JSON.stringify(target)};
      ${VISIBLE_DIALOG}.querySelector('button[value="ok"]').click();
    })()`);
    await browser.until(`${VISIBLE_DIALOG}?.querySelector(".roots-found")`, "the check's result");
    await browser.evaluate(`${VISIBLE_DIALOG}.querySelector('button[value="ok"]').click()`);
    await browser.until(
      `[...document.querySelectorAll(".roots-path")].some((path) => path.textContent === ${JSON.stringify(target)})`,
      "the new bulk folder",
    );
    const kept = await browser.evaluate<{ value: string; bar: string }>(`({
      value: document.querySelector('.pf-row[data-stage="batch-b"] [data-pipeline-field="storage"]').value,
      bar: document.querySelector('.pl-savebar-text').textContent,
    })`);
    assert.deepEqual(kept, { value: "store", bar: "Unsaved changes" });
    await browser.evaluate(`document.querySelector('[data-action="pipeline-revert"]').click()`);
  });

  test("Limits and routing saves tries, keep, parallel, timeout, cost cap and where a stage goes next", async () => {
    const before = (await saved()).version;
    await browser.open(`${base}/p/orchard/settings/limits`, ROWS);
    const values: [string, string][] = [
      ["tries", "4"],
      ["keep", "2"],
      ["parallel", "3"],
      ["timeout_min", "45"],
      ["cost_cap", "1.5"],
      ["on_pass", "finish"],
      ["on_fail", "retry-3"],
    ];
    for (const [field, value] of values) await setField("batch-a", field, value);
    await saveAndWait(before);
    const stage = await stageOf("batch-a");
    assert.deepEqual(
      values.map(([field]) => stage?.[field]),
      [4, 2, 3, 45, 1.5, "finish", "retry-3"],
    );
    assert.equal(await pipelinePageValue("batch-a", "on_fail"), "retry-3");
  });

  test("a page that hides some stages still names their errors, since they keep Save off", async () => {
    await browser.open(`${base}/p/orchard/settings/limits`, ROWS);
    await setField("batch-b", "tries", "1");
    await setField("batch-b", "keep", "3");
    await browser.until(`document.querySelector('.pf-row[data-stage="batch-b"].has-error')`, "the check's error");
    await browser.evaluate(`document.querySelector('.settings-nav a[href$="/settings/gates"]').click()`);
    await browser.until(`document.querySelector('.pf-page[data-concern="gates"]')`, "the Gates page");
    const shown = await browser.evaluate<string>(`document.querySelector('.pf-page').textContent`);
    assert.match(shown, /Batch B: shape and texture: it keeps more tries than it makes/);
    await browser.evaluate(`document.querySelector('[data-action="pipeline-revert"]').click()`);
  });

  test("on a phone every concern page fits the screen, its last column in view", async () => {
    await browser.viewport(VIEWPORTS.find((v) => v.name === "phone-390") as Viewport);
    try {
      for (const page of PAGES) {
        await browser.open(`${base}/p/orchard${page.path}`, ROWS);
        const fit = await browser.evaluate<{ wide: number; lastShown: boolean }>(`(() => {
          const last = [...document.querySelectorAll('.pf-row td:last-child select, .pf-row td:last-child input')].at(-1);
          last?.scrollIntoView({ block: "center", inline: "end" });
          const box = last?.getBoundingClientRect();
          return { wide: document.documentElement.scrollWidth - innerWidth, lastShown: !box || (box.right <= innerWidth && box.left >= 0) };
        })()`);
        assert.ok(fit.wide <= 0, `${page.path} is ${fit.wide}px wider than the screen`);
        assert.ok(fit.lastShown, `${page.path}: the last column cannot be brought into view`);
      }
    } finally {
      await browser.viewport(VIEWPORTS.find((v) => v.name === "desktop") as Viewport);
    }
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
