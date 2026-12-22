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

const writeJson = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

type Stage = Record<string, unknown> & { id: string };
type Saved = { version: number; pipeline: { stages: Stage[] } };

const PAGES = [
  {
    path: "/settings/step-kinds",
    label: "Step kinds",
    heads: ["Stage", "Covers the steps", "Step kind", "Effect"],
  },
  { path: "/settings/compute", label: "Compute", heads: ["Stage", "Covers the steps", "Runs on", "Effect"] },
  {
    path: "/settings/gates",
    label: "Gates",
    heads: ["Gate", "What the decider reviews", "Who decides", "Effect"],
  },
  { path: "/settings/storage", label: "Storage", heads: ["Stage", "Hands on", "Outputs go to", "Folder"] },
  {
    path: "/settings/limits",
    label: "Limits and routing",
    heads: ["Stage", "Limits", "When it fails", "When it passes"],
  },
];

const SECTIONS = [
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
  let config: string;

  const saved = async () => (await (await fetch(`${base}/p/orchard/api/pipeline`)).json()) as Saved;
  const stageOf = async (id: string) => (await saved()).pipeline.stages.find((stage) => stage.id === id);

  const setField = (stage: string, field: string, value: string) =>
    browser.evaluate(`(() => {
      const row = document.querySelector('.pf-row[data-stage="${stage}"]');
      const pill = row.querySelector('[data-action="pipeline-pick"][data-field="${field}"][data-value=' + JSON.stringify(${JSON.stringify(value)}) + ']');
      if (pill) return pill.click();
      const input = row.querySelector('[data-pipeline-field="${field}"]');
      input.value = ${JSON.stringify(value)};
      input.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);

  const picked = (stage: string, field: string) =>
    browser.evaluate<string>(
      `document.querySelector('.pf-row[data-stage="${stage}"] [data-action="pipeline-pick"][data-field="${field}"][aria-pressed="true"]')?.dataset.value ?? ""`,
    );

  const door = async (tab: string) => {
    await browser.evaluate(
      `[...document.querySelectorAll('.pf-doors [data-action="capability-door"]')].find((b) => b.textContent.trim() === ${JSON.stringify(tab)}).click()`,
    );
    return browser.evaluate<string>(`document.querySelector('.pf-doors pre').textContent`);
  };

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
    config = join(root, "config", "dashboard.json");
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
      const shown = await browser.evaluate<{
        title: string;
        current: string;
        crumb: string;
        heading: string;
        writes: string;
        facts: number;
        heads: string[];
      }>(`({
        title: document.title,
        current: document.querySelector('.settings-nav [aria-current="page"]')?.getAttribute('href') ?? '',
        crumb: document.querySelector('.settings-crumb')?.textContent ?? '',
        heading: document.querySelector('.pf-page h2')?.textContent ?? '',
        writes: document.querySelector('.pf-writes')?.textContent ?? '',
        facts: document.querySelectorAll('.pf-fact').length,
        heads: [...document.querySelectorAll('.pf-table thead th')].map((th) => th.textContent.trim()),
      })`);
      assert.match(shown.title, new RegExp(`^${page.label} · `));
      assert.equal(shown.current, `/p/orchard${page.path}`);
      assert.match(shown.crumb, new RegExp(`Orchard / settings · ${page.path}$`));
      assert.equal(shown.heading, page.label);
      assert.match(shown.writes, /^writes /);
      assert.ok(shown.writes.includes(join(store, "_pipeline", "pipeline.json")), shown.writes);
      assert.equal(shown.facts, 3);
      assert.deepEqual(shown.heads, page.heads);
      assert.ok((await door("File")).includes(join(store, "_pipeline", "pipeline.json")));
      const api = await door("API");
      assert.match(api, /POST .*\/api\/pipeline .*\n +\{"pipeline":/, api);
      assert.match(await door("CLI"), /thurcast pipeline save pipeline\.json --project 'orchard'/);
      assert.match(api, /POST \/p\/orchard\/api\/pipeline/);
      const unnamed = await browser.evaluate<string[]>(
        `[...document.querySelectorAll('.pf-row select, .pf-row input, .pf-row [role="group"]')].filter((el) => !el.getAttribute('aria-label')?.trim()).map((el) => el.outerHTML.slice(0, 60))`,
      );
      assert.deepEqual(unnamed, [], "every control names its field and its stage");
    });

  test("the Settings section list links every concern, each to its own place", async () => {
    await browser.open(`${base}/p/orchard/settings/compute`, ROWS);
    const links = await browser.evaluate<{ label: string; href: string; hint: string }[]>(
      `[...document.querySelectorAll('.settings-nav a')].map((a) => ({ label: a.querySelector('b').textContent.trim(), hint: a.querySelector('small')?.textContent ?? '', href: a.getAttribute('href') }))`,
    );
    assert.ok(
      links.every((link) => link.hint),
      "each page card says what the page holds",
    );
    assert.deepEqual(
      links.map((link) => link.label),
      SECTIONS,
    );
    for (const page of PAGES)
      assert.equal(links.find((link) => link.label === page.label)?.href, `/p/orchard${page.path}`);
    assert.equal(new Set(links.map((link) => link.href)).size, SECTIONS.length);
  });

  for (const [address, path, label] of [
    ["/settings", "/settings/compute", "Compute"],
    ["/settings#compute", "/settings/rental", "GPU rental"],
    ["/settings#project", "/settings/projects", "Projects"],
  ] as const)
    test(`${address} opens the ${label} page at its own address, with the section list beside it`, async () => {
      await browser.open(
        `${base}/p/orchard${address}`,
        `location.pathname === "/p/orchard${path}" && document.querySelector('.settings-nav [aria-current="page"]')`,
      );
      assert.deepEqual(
        await browser.evaluate<{ current: string[]; old: number; hash: string }>(
          `({ current: [...document.querySelectorAll('.settings-nav [aria-current="page"] b')].map((b) => b.textContent.trim()), old: document.querySelectorAll('.settings-card').length, hash: location.hash })`,
        ),
        { current: [label], old: 0, hash: "" },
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

  test("changing one stage's compute appends a version in which only that field changed", async () => {
    const before = await saved();
    await browser.open(`${base}/p/orchard/settings/compute`, ROWS);
    const pressed = await picked("cutout", "place");
    const next = pressed === "local-cpu" ? "any" : "local-cpu";
    await setField("cutout", "place", next);
    const dirty = await browser.evaluate<{ text: string; save: string }>(`({
      text: document.querySelector('.pf-dirty')?.textContent ?? '',
      save: document.querySelector('[data-action="pipeline-save"]')?.textContent.trim() ?? '',
    })`);
    assert.match(dirty.text, /1 unsaved change\b/);
    assert.equal(dirty.save, `Save as version ${before.version + 1}`);
    await saveAndWait(before.version);
    const after = await saved();
    const changes = after.pipeline.stages.flatMap((stage, index) => {
      const old = before.pipeline.stages[index] ?? {};
      return [...new Set([...Object.keys(stage), ...Object.keys(old)])]
        .filter((key) => JSON.stringify(stage[key]) !== JSON.stringify((old as Stage)[key]))
        .map((key) => `${stage.id}.${key}`);
    });
    assert.deepEqual(changes, ["cutout.place"]);
    assert.equal(after.version, before.version + 1);
    await browser.until(
      `(document.querySelector('.pf-saved')?.textContent ?? '').includes('Pipeline version ${after.version} is in use')`,
      "the saved version line",
    );
  });

  test("a choice goes back to its default, and the saved stage no longer has the field", async () => {
    const before = await saved();
    await browser.open(`${base}/p/orchard/settings/storage`, ROWS);
    await setField("cutout", "storage", "bulk");
    await saveAndWait(before.version);
    const middle = await saved();
    assert.equal(middle.pipeline.stages.find((stage) => stage.id === "cutout")?.storage, "bulk");
    await browser.until(`!document.querySelector('.pf-dirty')`, "the saved page");
    await setField("cutout", "storage", "");
    assert.equal(await picked("cutout", "storage"), "");
    await saveAndWait(middle.version);
    const after = await saved();
    assert.equal("storage" in (after.pipeline.stages.find((stage) => stage.id === "cutout") ?? {}), false);
  });

  test("Limits and routing routes every stage, gates included, and limits only the stages that run", async () => {
    const stages = (await saved()).pipeline.stages;
    await browser.open(`${base}/p/orchard/settings/limits`, ROWS);
    assert.deepEqual(
      await browser.evaluate<string[]>(`[...document.querySelectorAll('.pf-row')].map((row) => row.dataset.stage)`),
      stages.map((stage) => stage.id),
    );
    const gate = stages.find((stage) => stage.kind === "gate")?.id;
    assert.equal(
      await browser.evaluate<number>(
        `document.querySelectorAll('.pf-row[data-stage="${gate}"] input[type="number"]').length`,
      ),
      0,
    );
    assert.equal(
      await browser.evaluate<number>(
        `document.querySelectorAll('.pf-row[data-stage="${gate}"] [data-field="on_fail"]').length > 0`,
      ),
      true,
    );
  });

  test("Compute and Storage list the stages that run, not the gates", async () => {
    const runs = (await saved()).pipeline.stages.filter((stage) => stage.kind !== "gate").map((stage) => stage.id);
    for (const page of ["compute", "storage"]) {
      await browser.open(`${base}/p/orchard/settings/${page}`, ROWS);
      assert.deepEqual(
        await browser.evaluate<string[]>(`[...document.querySelectorAll('.pf-row')].map((row) => row.dataset.stage)`),
        runs,
        page,
      );
    }
  });

  test("Discard drops the page's unsaved changes", async () => {
    await browser.open(`${base}/p/orchard/settings/step-kinds`, ROWS);
    const was = await picked("previews", "step_kind");
    await setField("previews", "step_kind", was === "rig" ? "bake" : "rig");
    assert.equal(await browser.evaluate<number>(`document.querySelectorAll('.pf-dirty').length`), 1);
    await browser.evaluate(`document.querySelector('[data-action="pipeline-revert"]').click()`);
    assert.equal(await picked("previews", "step_kind"), was);
    assert.equal(await browser.evaluate<number>(`document.querySelectorAll('.pf-dirty').length`), 0);
  });

  test("a save after another editor saved first says it changed elsewhere, and Reload shows the newest", async () => {
    await browser.open(`${base}/p/orchard/settings/step-kinds`, ROWS);
    const was = await picked("previews", "step_kind");
    const mine = was === "rig" ? "bake" : "rig";
    await setField("previews", "step_kind", mine);
    const newest = await saved();
    const theirs = mine === "rig" ? "bake" : "rig";
    const elsewhere = await fetch(`${base}/p/orchard/api/pipeline`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({
        pipeline: {
          ...newest.pipeline,
          stages: newest.pipeline.stages.map((stage) =>
            stage.id === "previews" ? { ...stage, step_kind: theirs } : stage,
          ),
        },
        base: newest.version,
      }),
    });
    assert.equal(elsewhere.status, 200, await elsewhere.text());
    await browser.evaluate(`document.querySelector('[data-action="pipeline-save"]').click()`);
    await browser.until(
      `/changed elsewhere/i.test(document.querySelector('.pf-conflict')?.textContent ?? '')`,
      "the note",
    );
    assert.equal((await saved()).version, newest.version + 1);
    await browser.evaluate(`document.querySelector('[data-action="pipeline-reload"]').click()`);
    await browser.until(
      `!document.querySelector('.pf-conflict') && !document.querySelector('.pf-dirty')`,
      "the reload",
    );
    assert.equal(await picked("previews", "step_kind"), theirs);
  });

  test("Compute says a stage on a rented GPU waits while rentals are off", async () => {
    await browser.open(`${base}/p/orchard/settings/compute`, ROWS);
    const shown = await browser.evaluate<{ option: string; rented: string; local: string }>(`(() => {
      const row = (id) => document.querySelector('.pf-row[data-stage="' + id + '"]');
      return {
        option: row("batch-b").querySelector('[data-action="pipeline-pick"][data-value="rented-gpu"]').textContent,
        rented: row("batch-b").textContent,
        local: row("cutout").textContent,
      };
    })()`);
    assert.match(shown.option, /off/i);
    assert.match(shown.rented, /Rentals are off, so this stage waits/);
    assert.doesNotMatch(shown.local, /Rentals are off/);
  });

  test("Storage shows the project's folders, each with its Change button, and saves where each stage writes", async () => {
    const before = (await saved()).version;
    await browser.open(`${base}/p/orchard/settings/storage`, ROWS);
    const facts = await browser.evaluate<{ store: string; buttons: string[] }>(`({
      store: document.querySelector('.pf-fact .roots-path')?.textContent ?? '',
      buttons: [...document.querySelectorAll('.pf-fact [data-action="settings-root"]')].map((b) => b.dataset.field),
    })`);
    assert.deepEqual(facts, { store, buttons: ["store", "bulk", "bulkRoot"] });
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
    assert.equal(await picked("batch-b", "storage"), "store");
    assert.match(
      await browser.evaluate<string>(`document.querySelector('.pf-dirty')?.textContent ?? ''`),
      /1 unsaved change\b/,
    );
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
          const last = [...document.querySelectorAll('.pf-row td:last-child :is(select, input, button)')].at(-1);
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
  test("Storage says the folders could not be read when /api/settings fails", async () => {
    const { identifier } = (await browser.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `const realFetch = window.fetch; window.fetch = (input, init) => String(input).endsWith("/api/settings") ? Promise.resolve(new Response(JSON.stringify({ error: "the dashboard config cannot be read" }), { status: 500 })) : realFetch(input, init);`,
    })) as { identifier: string };
    try {
      await browser.open(`${base}/p/orchard/settings/storage`, ROWS);
      await browser.until(
        `document.querySelector('.pf-facts')?.textContent.includes("could not be read")`,
        "the storage error state",
      );
      assert.match(
        await browser.evaluate<string>(`document.querySelector('.pf-facts').textContent`),
        /the dashboard config cannot be read/,
      );
    } finally {
      await browser.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    }
  });

  test("Storage changes the default bulk root", async () => {
    const bulkRoot = join(root, "bulk-root");
    await browser.open(
      `${base}/p/orchard/settings/storage`,
      `${ROWS} && document.querySelector('[data-field="bulkRoot"]')`,
    );
    await browser.evaluate(`sessionStorage.setItem("thurcast-fleet-secret", ${JSON.stringify(SECRET)})`);
    await browser.evaluate(`document.querySelector('[data-action="settings-root"][data-field="bulkRoot"]').click()`);
    await browser.until(`document.querySelector('dialog[open] input[name="path"]')`, "the folder dialog");
    await browser.evaluate(
      `document.querySelector('dialog[open] input[name="path"]').value = ${JSON.stringify(bulkRoot)}`,
    );
    await browser.confirm("the folder check");
    await browser.until(
      `document.querySelector('dialog[open]')?.textContent.includes("Save the default bulk root")`,
      "the save dialog",
    );
    await browser.confirm("the save");
    await browser.until(
      `document.querySelector('.pf-facts')?.textContent.includes(${JSON.stringify(bulkRoot)})`,
      "the new bulk root on the page",
    );
    assert.equal(JSON.parse(readFileSync(config, "utf8")).bulk_root, bulkRoot);
    assert.match(await door("CLI"), /settings set bulk-root /);
  });
});
