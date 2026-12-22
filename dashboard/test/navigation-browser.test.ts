import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { pipelineOf, savePipeline } from "../../core/src/pipeline.ts";
import { addBatch, batch, cli, makeWorld, stage, tempDir } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const DESKTOP = VIEWPORTS.find((v) => v.name === "desktop") as (typeof VIEWPORTS)[number];

const PLACES: [string, string][] = [
  ["Pipeline", "/pipeline"],
  ["Review", "/review"],
  ["Assets", "/assets"],
  ["Agents", "/agents"],
  ["Activity", "/activity"],
  ["Settings", "/settings"],
];

const MOVED: [string, string][] = [
  ["/", "/pipeline"],
  ["/start", "/pipeline"],
  ["/home", "/pipeline"],
  ["/workflow", "/pipeline"],
  ["/gallery", "/assets"],
  ["/review/waiting", "/assets?filter=waiting"],
  ["/review/approved", "/assets?filter=approved"],
  ["/review/all", "/assets?filter=all"],
  ["/runs", "/activity#runs"],
  ["/monitor", "/activity?tab=machine#gpu"],
  ["/monitor/qa", "/activity?tab=qa"],
  ["/overview", "/activity?tab=machine#gpu"],
  ["/fleet", "/agents"],
  ["/capabilities", "/agents?tab=capabilities"],
];

function gatedProject() {
  const world = makeWorld();
  const concept = [stage("concept", { gate: "owner" }), stage("shape", { needs: ["concept"] })];
  assert.equal(addBatch(world, batch(world, "drafts", ["anvil", "bucket"], concept)).code, 0);
  const shape = [stage("shape", { gate: "owner" })];
  assert.equal(addBatch(world, batch(world, "late", ["anvil", "crate"], shape)).code, 0);
  assert.equal(cli(world, "run").code, 0);
  return world;
}

function agentDecidesConcept() {
  const world = gatedProject();
  const { pipeline } = pipelineOf(world.store);
  const stages = pipeline.stages.map((s) =>
    s.kind === "gate" && s.steps.includes("concept") ? { ...s, decides: "agent" as const } : s,
  );
  savePipeline(world.store, { ...pipeline, stages });
  return world;
}

function configWith(projects: { id: string; name: string; store: string }[]) {
  const file = join(tempDir("dashboard-nav"), "dashboard.json");
  writeFileSync(file, JSON.stringify({ projects }));
  return file;
}

describe("the left menu, its seven places and the Review inbox", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let dashboard: { server: ChildProcess; base: string };
  const page = (path: string) => `${dashboard.base}/p/demo${path}`;
  const menuLabels = () =>
    browser.evaluate<string[]>(`[...document.querySelectorAll('#side .side-nav a')].map((a) => a.dataset.entry)`);

  before(async () => {
    const world = gatedProject();
    dashboard = await startDashboard([
      "--config",
      configWith([
        { id: "demo", name: "Demo", store: world.store },
        { id: "auto", name: "Auto", store: agentDecidesConcept().store },
      ]),
    ]);
    browser = await Browser.launch(chromium as string);
    await browser.viewport(DESKTOP);
  });

  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  test("the menu holds exactly the seven places, in order, and nothing is named more", async () => {
    await browser.open(page("/pipeline"), "document.querySelector('#side .side-nav a')");
    assert.deepEqual(
      await menuLabels(),
      PLACES.map(([label]) => label),
    );
    const hrefs = await browser.evaluate<string[]>(
      `[...document.querySelectorAll('#side .side-nav a')].map((a) => new URL(a.href).pathname)`,
    );
    assert.deepEqual(
      hrefs,
      PLACES.map(([, path]) => `/p/demo${path}`),
    );
    assert.equal(
      await browser.evaluate<number>(
        `document.querySelectorAll('[id*="more" i], dialog[class*="more" i], #side [class*="more" i], #bar [class*="more" i], [data-action="open-more"], [data-entry*="more" i]').length`,
      ),
      0,
    );
    assert.ok(await browser.evaluate<boolean>(`document.querySelector('#side .machine-pulse') !== null`));
    for (const path of ["/more", "/p/demo/more"])
      assert.equal((await fetch(`${dashboard.base}${path}`)).status, 404, `${path} is not a page`);
  });

  test("each place's title is its menu label and its URL matches it", async () => {
    for (const [label, path] of PLACES) {
      await browser.open(
        page(path),
        `document.querySelector('main h1')?.textContent.trim() === ${JSON.stringify(label)}`,
      );
      const opensOn = path === "/settings" ? "/settings/compute" : path;
      assert.equal(await browser.evaluate<string>("location.pathname"), `/p/demo${opensOn}`);
      assert.equal(
        await browser.evaluate<string>(`document.querySelector('#side [aria-current="page"]')?.dataset.entry`),
        label,
      );
      const titled = path === "/settings" ? "Compute" : label;
      assert.match(await browser.evaluate<string>("document.title"), new RegExp(`\\b${titled}\\b`));
    }
  });

  test("no label on any page says lane, workflow or column: each is a stage", async () => {
    const settings = [
      "pipeline",
      "step-kinds",
      "compute",
      "rental",
      "gates",
      "storage",
      "limits",
      "projects",
      "agents",
      "style",
    ];
    const paths = [...PLACES.map(([, path]) => path), ...settings.map((name) => `/settings/${name}`)];
    const words = `(() => [document.title, document.body.innerText, ...[...document.querySelectorAll('[aria-label], [title], [placeholder]')].flatMap((el) => [el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('placeholder')])].filter(Boolean).join("\\n").split("\\n").filter((line) => /\\b(lanes?|workflows?|columns?)\\b/i.test(line) && !/\\b(GET|POST) /.test(line)))()`;
    for (const path of paths) {
      await browser.open(
        page(path),
        "document.querySelector('main h1') && !/Loading/.test(document.querySelector('main').innerText)",
      );
      assert.deepEqual(await browser.evaluate<string[]>(words), [], path);
      if (path !== "/pipeline") continue;
      assert.ok(await browser.evaluate<boolean>(`!!document.querySelector('[data-action="workflow-steps"]')`));
      await browser.evaluate(`document.querySelector('[data-action="workflow-steps"]').click()`);
      await browser.until("document.querySelector('.graph-node')", "the step view");
      await browser.evaluate(
        `document.querySelector('.graph-node').dispatchEvent(new MouseEvent('click', { bubbles: true }))`,
      );
      await browser.until("document.querySelector('.graph-panel')", "a step's details");
      assert.deepEqual(await browser.evaluate<string[]>(words), [], `${path}, a step's details`);
      await browser.evaluate(`document.querySelector('[data-action="workflow-simple"]').click()`);
    }
  });

  test("every old URL redirects to its new home with its tab or filter", async () => {
    for (const [old, home] of MOVED) {
      for (const [from, to] of [
        [old, `/p/demo${home}`],
        [`/p/demo${old}`, `/p/demo${home}`],
      ]) {
        if (from === "/p/demo/") continue;
        const response = await fetch(`${dashboard.base}${from}`, { redirect: "manual" });
        assert.equal(response.status, 302, `${from} answers ${response.status}`);
        assert.equal(response.headers.get("location"), to, `${from} moves`);
        assert.equal((await fetch(`${dashboard.base}${to}`)).status, 200, `${to} answers`);
      }
    }
    const kept = await fetch(page("/runs?run=anvil%7Cdrafts"), { redirect: "manual" });
    assert.equal(kept.headers.get("location"), "/p/demo/activity?run=anvil%7Cdrafts#runs");
    const many = await fetch(page("/runs?run=a&run=b"), { redirect: "manual" });
    assert.equal(many.headers.get("location"), "/p/demo/activity?run=a&run=b#runs");
    const fixed = await fetch(page("/monitor/qa?tab=gpu"), { redirect: "manual" });
    assert.equal(fixed.headers.get("location"), "/p/demo/activity?tab=qa");
    const both = await fetch(page("/review/all?asset=anvil"), { redirect: "manual" });
    assert.equal(both.headers.get("location"), "/p/demo/assets?filter=all&asset=anvil");
    for (const [label, path, tab] of [
      ["Assets", "/assets?filter=approved", "/assets?filter=approved"],
      ["Activity", "/activity#gpu", "/activity?tab=machine"],
      ["Activity", "/activity?tab=qa", "/activity?tab=qa"],
    ]) {
      await browser.open(
        page(path),
        `document.querySelector('main h1')?.textContent.trim() === ${JSON.stringify(label)}`,
      );
      const marked =
        label === "Assets"
          ? `document.querySelector('[data-filter="status"][data-value="approved"][aria-pressed="true"]') !== null`
          : `document.querySelector('main [aria-current="page"][href$="${tab}"]') !== null`;
      await browser.until(marked, `${path} to mark its tab or filter`);
    }
  });

  test("Agents shows how to set Fleet up when it is not configured", async () => {
    await browser.open(page("/agents"), "document.querySelector('main h1')");
    assert.ok(await browser.evaluate<boolean>(`document.querySelector('main').textContent.includes("Fleet")`));
    assert.ok(await browser.evaluate<boolean>(`document.querySelector('main a[href*="/settings"]') !== null`));
  });

  test("Review shows each waiting asset once, grouped by gate stage, and deciding removes it", async () => {
    await browser.open(page("/review"), "document.querySelectorAll('[data-gate-tab]').length === 2");
    const items: { asset: string; stage: string }[] = [];
    for (const tab of [1, 2]) {
      await browser.evaluate(`document.querySelector('[data-gate-tab]:nth-child(${tab})').click()`);
      await browser.until(
        `document.querySelector('[data-gate-tab]:nth-child(${tab})').getAttribute('aria-pressed') === 'true'`,
        `gate ${tab}`,
      );
      items.push(
        ...(await browser.evaluate<{ asset: string; stage: string }[]>(
          `[...document.querySelectorAll('.inbox-item')].map((el) => ({ asset: el.dataset.asset, stage: el.closest('[data-gate-stage]').dataset.gateStage }))`,
        )),
      );
    }
    assert.deepEqual(items.map((i) => i.asset).sort(), ["anvil", "bucket", "crate"]);
    assert.deepEqual([...new Set(items.map((i) => i.stage))].sort(), ["concept", "shape"]);
    const count = () =>
      browser.evaluate<string>(`document.querySelector('#side [data-entry="Review"] .count')?.textContent`);
    assert.equal(await count(), "3");
    await browser.open(
      page("/review?asset=bucket"),
      `document.querySelector('.inbox-detail h2')?.textContent === "bucket"`,
    );
    await browser.evaluate(`document.querySelector('.inbox-detail [data-action=step-approve]').click()`);
    await browser.until(`!document.querySelector('.inbox-item[data-asset="bucket"]')`, "bucket leaves the inbox");
    await browser.until(
      `document.querySelector('#side [data-entry="Review"] .count')?.textContent === "2"`,
      "the count drops",
    );
  });

  test("Review knows each gate stage's heading even when nothing is listed under it", async () => {
    const inbox = (await (await fetch(page("/api/inbox"))).json()) as {
      groups: { stage: string; label: string }[];
      labels: Record<string, string>;
    };
    for (const group of inbox.groups) assert.equal(inbox.labels[group.stage], group.label);
    assert.ok(!inbox.groups.some((g) => g.stage === "views"), "nothing waits at views");
    assert.equal(inbox.labels.views, inbox.labels.concept, "views shares concept's gate and so its heading");
  });

  test("a gate an agent decides never reaches Review", async () => {
    const inbox = (await (await fetch(`${dashboard.base}/p/auto/api/inbox`)).json()) as {
      total: number;
      groups: { stage: string; items: { asset: string }[] }[];
    };
    assert.deepEqual(
      inbox.groups.map((g) => g.stage),
      ["shape"],
    );
    assert.deepEqual(inbox.groups[0]?.items.map((i) => i.asset).sort(), ["anvil", "crate"]);
    assert.equal(inbox.total, 2);
  });

  test("a run row opens Review on its own batch's gate when the asset waits in two batches", async () => {
    await browser.open(page("/activity"), "document.querySelector('[data-run-asset]')");
    await browser.openRunAsset("anvil");
    await browser.evaluate(`document.querySelector('[data-run="anvil|late"] [data-action=toggle-run]').click()`);
    await browser.until(`document.querySelector('[data-run="anvil|late"] .decide-in-review a')`, "anvil's late gate");
    await browser.evaluate(`document.querySelector('[data-run="anvil|late"] .decide-in-review a').click()`);
    await browser.until(
      `document.querySelector('.inbox-detail')?.dataset.batch === "late"`,
      "the late batch's decision",
    );
    assert.equal(await browser.evaluate<string>("document.querySelector('.inbox-detail h2').textContent"), "anvil");
    const inbox = (await (await fetch(page("/api/inbox"))).json()) as { groups: { stage: string; label: string }[] };
    const shape = inbox.groups.find((g) => g.stage === "shape")?.label as string;
    assert.ok(
      (await browser.evaluate<string>("document.querySelector('.inbox-detail .inbox-gate').textContent")).startsWith(
        `${shape} · `,
      ),
    );
  });

  test("run rows link to Review instead of deciding there", async () => {
    await browser.open(page("/activity"), "document.querySelector('[data-run-asset]')");
    await browser.openRunAsset("crate");
    await browser.evaluate(`document.querySelector('[data-run="crate|late"] [data-action=toggle-run]').click()`);
    await browser.until("document.querySelector('.step')", "the steps of crate");
    assert.equal(
      await browser.evaluate<number>("document.querySelectorAll('main [data-action=step-approve]').length"),
      0,
    );
    assert.ok(
      await browser.evaluate<boolean>(
        `document.querySelector('main .step a[href$="/review?asset=crate&batch=late"]') !== null`,
      ),
    );
    await browser.evaluate(`document.querySelector('main .step a[href$="/review?asset=crate&batch=late"]').click()`);
    await browser.until(
      `document.querySelector('.inbox-detail h2')?.textContent === "crate"`,
      "crate's decision opens",
    );
  });

  test("a gate an agent decides keeps no Review link, and a link to an asset that waits on no one says so", async () => {
    await browser.open(`${dashboard.base}/p/auto/activity`, "document.querySelector('[data-run-asset]')");
    await browser.openRunAsset("bucket");
    await browser.evaluate(`document.querySelector('[data-run="bucket|drafts"] [data-action=toggle-run]').click()`);
    await browser.until("document.querySelector('.step')", "the steps of bucket");
    assert.equal(
      await browser.evaluate<boolean>(`document.querySelector('main .step a[href$="/review?asset=bucket"]') !== null`),
      false,
    );
    await browser.open(`${dashboard.base}/p/auto/review?asset=bucket`, "document.querySelector('.inbox-missing')");
    assert.equal(
      await browser.evaluate<string | null>("document.querySelector('.inbox-detail h2')?.textContent ?? null"),
      null,
    );
    assert.match(
      await browser.evaluate<string>("document.querySelector('.inbox-missing')?.textContent ?? ''"),
      /bucket waits on no one/,
    );
  });
});
