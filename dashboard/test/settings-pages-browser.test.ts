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

const writeJson = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

type Stage = Record<string, unknown> & { id: string };
type Saved = { version: number; pipeline: { stages: Stage[] } };

const MENU = ["Pipeline", "Style", "GPU rental", "Projects and storage", "Agents and access"];
const MENU_PATHS = [
  "/settings/pipeline",
  "/settings/style",
  "/settings/rental",
  "/settings/projects",
  "/settings/agents",
];
const COLUMNS = [
  { old: "/settings/step-kinds", column: "fields-step-kinds", head: "Kind" },
  { old: "/settings/compute", column: "fields-compute", head: "Runs on" },
  { old: "/settings/gates", column: "fields-gates", head: "Who decides" },
  { old: "/settings/storage", column: "fields-storage", head: "Storage" },
  { old: "/settings/limits", column: "fields-limits", head: "Limits and routing" },
];
const FIELDS = "/p/orchard/settings/pipeline?tab=fields";
const ROWS = "document.querySelector('.pf-row')";
const SECRET = "fixture-secret-for-settings-pages";
const VISIBLE_DIALOG = `document.querySelector("dialog.fleet-dialog[open]")`;
const CORAL = `(() => {
  const visible = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && r.bottom > 0 && r.top < innerHeight; };
  const probe = document.createElement("i");
  probe.style.color = "var(--coral)";
  document.body.append(probe);
  const tone = getComputedStyle(probe).color;
  probe.remove();
  const ownText = (e) => [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
  const wears = (e) => { const s = getComputedStyle(e); return s.backgroundColor === tone || (s.color === tone && ownText(e)) || (s.borderTopColor === tone && parseFloat(s.borderTopWidth) > 0); };
  const coral = [...document.querySelectorAll("body *")].filter(visible).filter(wears);
  return coral.filter((e) => !coral.some((outer) => outer !== e && outer.contains(e)))
    .map((e) => (e.matches("a, button, summary, input") ? "control " : "") + e.tagName + " " + e.textContent.trim().slice(0, 30));
})()`;

describe("Settings in five pages, in a browser", {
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
      const input = row.querySelector('[data-pick-field="${field}"], [data-pipeline-field="${field}"]');
      input.value = ${JSON.stringify(value)};
      input.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);

  const fieldValue = (stage: string, field: string) =>
    browser.evaluate<string>(
      `document.querySelector('.pf-row[data-stage="${stage}"] :is([data-pick-field="${field}"], [data-pipeline-field="${field}"])')?.value ?? ""`,
    );

  const door = async (tab: string) => {
    await browser.evaluate(
      `[...document.querySelectorAll('.pf-doors [data-action="capability-door"]')].find((b) => b.textContent.trim() === ${JSON.stringify(tab)}).click()`,
    );
    return browser.evaluate<string>(`document.querySelector('.pf-doors pre').textContent`);
  };

  const saveAndWait = async (version: number) => {
    await browser.evaluate(`document.querySelector('[data-action="pipeline-save"]').click()`);
    for (let tries = 0; tries < 50; tries++) {
      if ((await saved()).version > version) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.fail("the page did not save a new pipeline version");
  };

  const stagesValue = async (stage: string, field: string) => {
    await browser.open(`${base}/p/orchard/settings/pipeline`, "document.querySelector('.pl-row')");
    return browser.evaluate<string>(`(() => {
      document.querySelector('.pl-row[data-stage="${stage}"] [data-action="pipeline-select"]').click();
      const el = document.querySelector('.pl-panel [data-pipeline-field="${field}"]:checked') ?? document.querySelector('.pl-panel [data-pipeline-field="${field}"]');
      return el?.value ?? "";
    })()`);
  };

  const openFields = () => browser.open(`${base}${FIELDS}`, ROWS);

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "thurcast-settings-pages-"));
    store = makeWorld().store;
    writeJson(join(store, "_pipeline", "settings.json"), {
      version: 3,
      rentals: {
        ceiling: 50,
        accounts: [{ id: "spare", provider: "runpod", label: "Spare", enabled: false }],
        order: ["spare"],
      },
    });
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
    await browser.viewport(viewport("desktop"));
  });

  after(async () => {
    await browser?.close();
    server?.kill();
    rmSync(root, { recursive: true, force: true });
  });

  test("the settings menu lists five pages, each at its own address", async () => {
    await browser.open(`${base}/p/orchard/settings`, `document.querySelector('.settings-nav [aria-current="page"]')`);
    const shown = await browser.evaluate<{ labels: string[]; hrefs: string[]; current: string; path: string }>(`({
      labels: [...document.querySelectorAll('.settings-nav a')].map((a) => a.textContent.trim()),
      hrefs: [...document.querySelectorAll('.settings-nav a')].map((a) => a.getAttribute('href')),
      current: document.querySelector('.settings-nav [aria-current="page"]').textContent.trim(),
      path: location.pathname,
    })`);
    assert.deepEqual(shown.labels, MENU);
    assert.deepEqual(
      shown.hrefs,
      MENU_PATHS.map((path) => `/p/orchard${path}`),
    );
    assert.equal(shown.current, "Pipeline");
    assert.equal(shown.path, "/p/orchard/settings/pipeline");
  });

  test("Pipeline has two tabs, Stages and All fields, and the menu marks Pipeline on both", async () => {
    for (const [path, tab] of [
      ["/p/orchard/settings/pipeline", "Stages"],
      [FIELDS, "All fields"],
    ] as const) {
      await browser.open(`${base}${path}`, `document.querySelector('.settings-tabs [aria-current="page"]')`);
      const shown = await browser.evaluate<{ tabs: string[]; current: string; menu: string }>(`({
        tabs: [...document.querySelectorAll('.settings-tabs a')].map((a) => a.textContent.trim()),
        current: document.querySelector('.settings-tabs [aria-current="page"]').textContent.trim(),
        menu: document.querySelector('.settings-nav [aria-current="page"]').textContent.trim(),
      })`);
      assert.deepEqual(shown, { tabs: ["Stages", "All fields"], current: tab, menu: "Pipeline" }, path);
    }
  });

  test("the Pipeline heading and its tabs share one row on a desktop, and no tab is clipped on a phone", async () => {
    for (const size of ["desktop", "phone-360"])
      for (const path of ["/p/orchard/settings/pipeline", FIELDS]) {
        await browser.viewport(viewport(size));
        try {
          await browser.open(`${base}${path}`, `document.querySelector('.settings-tabs [aria-current="page"]')`);
          const shown = await browser.evaluate<{ heading: string; oneRow: boolean; clipped: string[] }>(`(() => {
            const h2 = document.querySelector('.settings-content h2');
            const tabs = document.querySelector('.settings-tabs');
            const a = h2?.getBoundingClientRect();
            const b = tabs.getBoundingClientRect();
            return {
              heading: h2?.textContent.trim() ?? '',
              oneRow: Boolean(a) && b.top < a.bottom && b.bottom > a.top && b.left > a.right,
              clipped: [...tabs.querySelectorAll('a')].filter((t) => { const r = t.getBoundingClientRect(); return r.left < 0 || r.right > innerWidth || t.scrollWidth > t.clientWidth; }).map((t) => t.textContent.trim()),
            };
          })()`);
          assert.equal(shown.heading, "Pipeline", `${size} ${path}`);
          if (size === "desktop") assert.ok(shown.oneRow, path);
          assert.deepEqual(shown.clipped, [], `${size} ${path}`);
        } finally {
          await browser.viewport(viewport("desktop"));
        }
      }
  });

  for (const { old, column, head } of COLUMNS)
    for (const size of ["desktop", "phone-360"])
      test(`${old} lands on All fields with the ${head} column in view, ${size}`, async () => {
        await browser.viewport(viewport(size));
        try {
          await browser.open(
            `${base}/p/orchard${old}`,
            `location.search === "?tab=fields" && document.getElementById(${JSON.stringify(column)}) && document.querySelector('.pf-row')`,
          );
          await browser.until(
            `(() => {
            const th = document.getElementById(${JSON.stringify(column)});
            const r = th.getBoundingClientRect();
            const wrap = th.closest('.pf-table-wrap').getBoundingClientRect();
            return r.top >= 0 && r.top < innerHeight && r.left >= Math.max(0, wrap.left) - 1 && r.left < Math.min(innerWidth, wrap.right);
          })()`,
            `the ${head} column on screen`,
          );
          const shown = await browser.evaluate<{ path: string; hash: string; head: string }>(`({
            path: location.pathname,
            hash: location.hash,
            head: document.getElementById(${JSON.stringify(column)}).textContent.trim(),
          })`);
          assert.deepEqual(shown, { path: "/p/orchard/settings/pipeline", hash: `#${column}`, head });
        } finally {
          await browser.viewport(viewport("desktop"));
        }
      });

  test("the limits of every stage are folded at rest, open when the old address lands on them, and stay open while edited", async () => {
    await openFields();
    assert.equal(
      await browser.evaluate<number>(`document.querySelectorAll('.pf-row details.fields-more[open]').length`),
      0,
    );
    await browser.open(`${base}/p/orchard/settings/limits`, ROWS);
    const rows = await browser.evaluate<number>(`document.querySelectorAll('.pf-row').length`);
    assert.equal(
      await browser.evaluate<number>(`document.querySelectorAll('.pf-row details[data-open-all][open]').length`),
      rows,
    );
    await openFields();
    await browser.evaluate(
      `document.querySelector('.pf-row[data-stage="cutout"] details[data-open-all]').querySelector('summary').click()`,
    );
    await setField("cutout", "tries", "5");
    assert.equal(
      await browser.evaluate<boolean>(
        `document.querySelector('.pf-row[data-stage="cutout"] details[data-open-all]').open`,
      ),
      true,
    );
    assert.match(
      await browser.evaluate<string>(
        `document.querySelector('.pf-row[data-stage="cutout"] details[data-open-all] summary').textContent`,
      ),
      /tries 5/,
    );
    await setField("cutout", "timeout_min", "40");
    await setField("cutout", "on_pass", "finish");
    const summary = await browser.evaluate<string>(
      `document.querySelector('.pf-row[data-stage="cutout"] details[data-open-all] summary').textContent`,
    );
    assert.match(summary, /minutes 40/);
    assert.match(summary, /then Finish/);
    await browser.evaluate(`document.querySelector('[data-action="pipeline-revert"]').click()`);
  });

  test("All fields shows every stage with its five columns, its file, command and route", async () => {
    await openFields();
    const shown = await browser.evaluate<{ heads: string[]; rows: string[]; writes: string; title: string }>(`({
      heads: [...document.querySelectorAll('.pf-table thead th')].map((th) => th.textContent.trim()),
      rows: [...document.querySelectorAll('.pf-row')].map((row) => row.dataset.stage),
      writes: document.querySelector('.pf-writes')?.textContent ?? '',
      title: document.title,
    })`);
    assert.deepEqual(shown.heads, ["Stage", ...COLUMNS.map((c) => c.head)]);
    assert.deepEqual(
      shown.rows,
      (await saved()).pipeline.stages.map((stage) => stage.id),
    );
    assert.match(shown.title, /^All fields · /);
    assert.ok(shown.writes.includes(join(store, "_pipeline", "pipeline.json")), shown.writes);
    assert.ok((await door("File")).includes(join(store, "_pipeline", "pipeline.json")));
    assert.match(await door("API"), /POST \/p\/orchard\/api\/pipeline/);
    assert.match(await door("CLI"), /thurcast pipeline save pipeline\.json --project 'orchard'/);
    const unnamed = await browser.evaluate<string[]>(
      `[...document.querySelectorAll('.pf-row select, .pf-row input')].filter((el) => !el.getAttribute('aria-label')?.trim()).map((el) => el.outerHTML.slice(0, 60))`,
    );
    assert.deepEqual(unnamed, [], "every control names its field and its stage");
  });

  test("a gate has a decider and routing, and no kind, machine, storage or limits", async () => {
    await openFields();
    const fields = await browser.evaluate<string[]>(
      `[...document.querySelectorAll('.pf-row[data-stage="gate-2"] :is([data-pick-field], [data-pipeline-field])')].map((el) => el.dataset.pickField ?? el.dataset.pipelineField)`,
    );
    assert.deepEqual(fields, ["decides", "reviews", "on_fail", "on_pass"]);
  });

  test("every field saves through one draft as the next version, and the Stages tab shows it", async () => {
    const before = (await saved()).version;
    await openFields();
    const values: [string, string, string][] = [
      ["cutout", "step_kind", "retopology"],
      ["batch-a", "place", "local-gpu"],
      ["batch-a", "gpu", "desk-gpu"],
      ["batch-a", "worker", "tidy-worker"],
      ["gate-2", "decides", "agent"],
      ["gate-2", "reviews", "the cut-out silhouettes"],
      ["batch-b", "storage", "bulk"],
      ["batch-a", "tries", "4"],
      ["batch-a", "keep", "2"],
      ["batch-a", "parallel", "3"],
      ["batch-a", "timeout_min", "45"],
      ["batch-a", "cost_cap", "1.5"],
      ["batch-a", "on_pass", "finish"],
      ["batch-a", "on_fail", "retry-3"],
    ];
    for (const [stage, field, value] of values) await setField(stage, field, value);
    assert.match(
      await browser.evaluate<string>(`document.querySelector('.pf-dirty')?.textContent ?? ''`),
      new RegExp(`${values.length} unsaved changes`),
    );
    assert.equal(
      await browser.evaluate<string>(`document.querySelector('[data-action="pipeline-save"]').textContent.trim()`),
      `Save as version ${before + 1}`,
    );
    await saveAndWait(before);
    const after = await saved();
    assert.equal(after.version, before + 1);
    for (const [stage, field, value] of values)
      assert.equal(String(after.pipeline.stages.find((s) => s.id === stage)?.[field]), value, `${stage}.${field}`);
    assert.equal(await stagesValue("batch-a", "on_fail"), "retry-3");
    assert.equal(await stagesValue("gate-2", "decides"), "agent");
  });

  test("a choice goes back to its default, and the saved stage no longer has the field", async () => {
    const before = await saved();
    await openFields();
    await setField("cutout", "storage", "store");
    await saveAndWait(before.version);
    const middle = await saved();
    assert.equal(middle.pipeline.stages.find((stage) => stage.id === "cutout")?.storage, "store");
    await browser.until(`!document.querySelector('.pf-dirty')`, "the saved page");
    await setField("cutout", "storage", "");
    await saveAndWait(middle.version);
    assert.equal("storage" in ((await stageOf("cutout")) ?? {}), false);
  });

  test("Discard drops the unsaved changes", async () => {
    await openFields();
    const was = await fieldValue("previews", "step_kind");
    await setField("previews", "step_kind", was === "rig" ? "bake" : "rig");
    assert.equal(await browser.evaluate<number>(`document.querySelectorAll('.pf-dirty').length`), 1);
    await browser.evaluate(`document.querySelector('[data-action="pipeline-revert"]').click()`);
    assert.equal(await fieldValue("previews", "step_kind"), was);
    assert.equal(await browser.evaluate<number>(`document.querySelectorAll('.pf-dirty').length`), 0);
  });

  test("a save after another editor saved first says it changed elsewhere, and Reload shows the newest", async () => {
    await openFields();
    const was = await fieldValue("previews", "step_kind");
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
    assert.equal(await fieldValue("previews", "step_kind"), theirs);
  });

  test("a stage on a rented GPU says it waits while rentals are off", async () => {
    await openFields();
    await setField("batch-b", "place", "rented-gpu");
    const shown = await browser.evaluate<{ option: string; rented: string; local: string }>(`(() => {
      const row = (id) => document.querySelector('.pf-row[data-stage="' + id + '"]');
      return {
        option: row("batch-b").querySelector('[data-pick-field="place"] option[value="rented-gpu"]').textContent,
        rented: row("batch-b").textContent,
        local: row("cutout").textContent,
      };
    })()`);
    assert.match(shown.option, /off/i);
    assert.match(shown.rented, /Rentals are off, so this stage waits/);
    assert.doesNotMatch(shown.local, /Rentals are off/);
    await browser.evaluate(`document.querySelector('[data-action="pipeline-revert"]')?.click()`);
  });

  test("a stage's error shows on its row and keeps Save off", async () => {
    await openFields();
    await setField("batch-b", "tries", "1");
    await setField("batch-b", "keep", "3");
    await browser.until(`document.querySelector('.pf-row[data-stage="batch-b"].has-error')`, "the check's error");
    assert.match(
      await browser.evaluate<string>(`document.querySelector('.pf-row[data-stage="batch-b"]').textContent`),
      /it keeps more tries than it makes/,
    );
    assert.equal(
      await browser.evaluate<boolean>(`document.querySelector('[data-action="pipeline-save"]').disabled`),
      true,
    );
    await browser.evaluate(`document.querySelector('[data-action="pipeline-revert"]').click()`);
  });

  test("Projects and storage shows the project's folders, each with its Change button", async () => {
    await browser.open(`${base}/p/orchard/settings/projects`, `document.querySelector('.project-folders .roots-path')`);
    const facts = await browser.evaluate<{ store: string; buttons: string[]; heading: string }>(`({
      store: document.querySelector('.project-folders .roots-path')?.textContent ?? '',
      buttons: [...document.querySelectorAll('[data-action="settings-root"]')].map((b) => b.dataset.field),
      heading: document.querySelector('.pf-page h2')?.textContent ?? '',
    })`);
    assert.deepEqual(facts, { store, buttons: ["store", "bulk", "bulkRoot"], heading: "Projects and storage" });
  });

  test("Projects and storage changes the default bulk root", async () => {
    const bulkRoot = join(root, "bulk-root");
    await browser.open(`${base}/p/orchard/settings/projects`, `document.querySelector('[data-field="bulkRoot"]')`);
    await browser.evaluate(`sessionStorage.setItem("thurcast-fleet-secret", ${JSON.stringify(SECRET)})`);
    await browser.evaluate(`document.querySelector('details.bulk-root > summary').click()`);
    await browser.evaluate(`document.querySelector('[data-action="settings-root"][data-field="bulkRoot"]').click()`);
    await browser.until(`${VISIBLE_DIALOG}?.querySelector('input[name="path"]')`, "the folder dialog");
    await browser.evaluate(`${VISIBLE_DIALOG}.querySelector('input[name="path"]').value = ${JSON.stringify(bulkRoot)}`);
    await browser.confirm("the folder check");
    await browser.until(
      `document.querySelector('dialog[open]')?.textContent.includes("Save the default bulk root")`,
      "the save dialog",
    );
    await browser.confirm("the save");
    await browser.until(
      `document.querySelector('.bulk-root')?.textContent.includes(${JSON.stringify(bulkRoot)})`,
      "the new bulk root on the page",
    );
    assert.ok(
      await browser.evaluate<boolean>(`document.querySelector('details.bulk-root').open`),
      "the fold stays open",
    );
    assert.equal(JSON.parse(readFileSync(config, "utf8")).bulk_root, bulkRoot);
  });

  test("Projects and storage says the folders could not be read when /api/settings fails", async () => {
    const { identifier } = (await browser.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `const realFetch = window.fetch; window.fetch = (input, init) => String(input).endsWith("/api/settings") ? Promise.resolve(new Response(JSON.stringify({ error: "the dashboard config cannot be read" }), { status: 500 })) : realFetch(input, init);`,
    })) as { identifier: string };
    try {
      await browser.open(`${base}/p/orchard/settings/projects`, `document.querySelector('.pf-facts')`);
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

  test("an old /settings#<concern> address lands on its All fields column", async () => {
    await browser.open(`${base}/p/orchard/settings#limits`, ROWS);
    assert.equal(
      await browser.evaluate<string>("location.pathname + location.search + location.hash"),
      "/p/orchard/settings/pipeline?tab=fields#fields-limits",
    );
  });

  test("removing a stage goes through its named row menu", async () => {
    await browser.open(`${base}/p/orchard/settings/pipeline`, "document.querySelector('.pl-row')");
    const shown = await browser.evaluate<{ bare: string[]; menu: string; inside: boolean }>(`(() => {
      const row = document.querySelector('.pl-row[data-stage="cutout"]');
      const remove = row.querySelector('[data-action="pipeline-remove"]');
      return {
        bare: [...document.querySelectorAll('.settings-content button, .settings-content summary')].filter((b) => /^[-−–]$/.test(b.textContent.trim())).map((b) => b.outerHTML.slice(0, 60)),
        menu: remove.closest('details.row-menu').querySelector('summary').getAttribute('aria-label'),
        inside: !!remove.closest('details.row-menu'),
      };
    })()`);
    assert.deepEqual(shown.bare, []);
    assert.ok(shown.inside);
    assert.match(shown.menu, /^More for .+: .*remove/);
  });

  test("removing a rental account goes through its named row menu", async () => {
    await browser.open(
      `${base}/p/orchard/settings/rental`,
      `document.querySelector('.rental-account[data-account="spare"]')`,
    );
    const menu = await browser.evaluate<{ label: string; actions: string[]; loose: string[] }>(`(() => {
      const row = document.querySelector('.rental-account[data-account="spare"]');
      const details = row.querySelector('[data-action="rental-remove"]').closest('details.row-menu');
      return {
        label: details?.querySelector('summary').getAttribute('aria-label') ?? '',
        actions: [...(details?.querySelectorAll('[data-action]') ?? [])].map((b) => b.dataset.action),
        loose: [...row.querySelectorAll('[data-action="rental-remove"]')].filter((b) => !b.closest('details.row-menu')).map((b) => b.outerHTML.slice(0, 60)),
      };
    })()`);
    assert.match(menu.label, /^More for Spare: .*remove/);
    assert.ok(menu.actions.includes("rental-remove"), JSON.stringify(menu));
    assert.deepEqual(menu.loose, []);
    const open = await browser.evaluate<string[]>(`(() => {
      const details = document.querySelector('.rental-account[data-account="spare"] details.row-menu');
      details.open = true;
      return [...details.querySelectorAll('.row-menu-list button')].filter((b) => {
        const r = b.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return !(r.bottom <= innerHeight && b.contains(hit));
      }).map((b) => b.textContent.trim());
    })()`);
    assert.deepEqual(open, [], "every action of the open menu can be clicked");
  });

  test("each settings page holds exactly one coral control at rest", async () => {
    const wrong: string[] = [];
    for (const size of ["desktop", "phone-360"]) {
      await browser.viewport(viewport(size));
      try {
        for (const path of [...MENU_PATHS, "/settings/pipeline?tab=fields"]) {
          await browser.open(`${base}/p/orchard${path}`, `document.querySelector('.settings-content > *')`);
          await browser.until(`${CORAL}.length === 1`, `${path} to settle`, 3000).catch(() => undefined);
          const coral = await browser.evaluate<string[]>(CORAL);
          if (coral.length !== 1 || !coral[0].startsWith("control "))
            wrong.push(`${size} ${path}: [${coral.join(" | ")}]`);
        }
      } finally {
        await browser.viewport(viewport("desktop"));
      }
    }
    assert.deepEqual(wrong, []);
  });

  test("on a phone the menu and the page tabs are whole, and the page starts on the first screen", async () => {
    await browser.viewport(viewport("phone-360"));
    try {
      for (const path of ["/settings/pipeline", "/settings/pipeline?tab=fields", "/settings/projects"]) {
        await browser.open(
          `${base}/p/orchard${path}`,
          `document.querySelector('.settings-nav a') && document.querySelector('.settings-content > *')`,
        );
        const fit = await browser.evaluate<{ clipped: string[]; menuBottom: number; wide: number }>(`(() => {
          const clipped = (el) => {
            const r = el.getBoundingClientRect();
            if (r.left < 0 || r.right > innerWidth) return true;
            for (let p = el.parentElement; p; p = p.parentElement) {
              const s = getComputedStyle(p);
              if (s.overflowX === 'visible') continue;
              const b = p.getBoundingClientRect();
              if (r.left < b.left - 0.5 || r.right > b.right + 0.5) return true;
            }
            return false;
          };
          const tabs = [...document.querySelectorAll('.settings-nav a, .settings-tabs a')];
          return {
            clipped: tabs.filter(clipped).map((a) => a.textContent.trim()),
            menuBottom: document.querySelector('.settings-nav').getBoundingClientRect().bottom,
            wide: document.documentElement.scrollWidth - innerWidth,
          };
        })()`);
        assert.deepEqual(fit.clipped, [], path);
        assert.ok(fit.menuBottom < 780 / 2, `${path}: the menu ends ${fit.menuBottom}px down`);
        assert.ok(fit.wide <= 0, `${path} is ${fit.wide}px wider than the screen`);
      }
    } finally {
      await browser.viewport(viewport("desktop"));
    }
  });
});
