import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { addBatch, batch, makeWorld, stage } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const MACHINE_READY = "document.querySelector('#rentals .account-spend li')";
const RUNS_READY = "document.querySelectorAll('#runs .run-asset').length > 0";
const ASSETS = Array.from({ length: 40 }, (_, i) => `prop_${String(i).padStart(2, "0")}`);
const CONTROLS = "main a, main button, main input, main select, main summary, main textarea";
const HOUR_MS = 3_600_000;

const writeJson = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

const rentedPod = (store: string, name: string, account: string) =>
  writeJson(join(store, "_pipeline", "rentals", "instances", `${name}.json`), {
    version: 2,
    name,
    provider: "runpod",
    account,
    id: `pod-${name}`,
    batch: "b1",
    stages: ["shape"],
    round: "r1",
    worker: "fake",
    gpu_type: "NVIDIA A40",
    gpu_count: 1,
    price_per_hour: 36,
    projected_seconds: 600,
    created_at: new Date(Date.now() - 2 * HOUR_MS).toISOString(),
    running_at: new Date(Date.now() - 2 * HOUR_MS).toISOString(),
    deleted_at: new Date(Date.now() - HOUR_MS).toISOString(),
    jobs: 4,
    sampled: { model_load: 300, compute: 1800, waiting: 100 },
    transfers: { files: 4, bytes: 1000, retries: 0, seconds: 900 },
  });

describe("the Activity page, in a browser", { skip: chromium ? false : "no Chromium found" }, () => {
  let root: string;
  let base: string;
  let server: ChildProcess;
  let browser: Browser;
  let store: string;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "thurcast-activity-"));
    const world = makeWorld();
    ({ store } = world);
    for (let n = 0; n < 8; n++)
      assert.equal(
        addBatch(world, batch(world, `wave-${n}`, n < 7 ? ASSETS : ASSETS.slice(0, 20), [stage("shape")])).code,
        0,
      );
    writeJson(join(store, "_pipeline", "settings.json"), {
      version: 3,
      rentals: {
        ceiling: 50,
        accounts: [
          { id: "studio", provider: "runpod", label: "Studio", enabled: true, ceiling: 40 },
          { id: "spare", provider: "runpod", label: "Spare", enabled: false },
        ],
        order: ["studio", "spare"],
      },
    });
    rentedPod(store, "a", "studio");
    const config = join(root, "config", "dashboard.json");
    writeJson(config, { title: "Fixture", projects: [{ id: "orchard", name: "Orchard", store }] });
    ({ server, base } = await startDashboard(["--config", config], {
      env: {
        PATH: process.env.PATH ?? "",
        XDG_STATE_HOME: join(root, "state"),
        THURCAST_SECRET_TOOL: "/nonexistent/secret-tool",
      },
    }));
    browser = await Browser.launch(chromium as string);
    await browser.viewport(VIEWPORTS.find((v) => v.name === "desktop") as Viewport);
  });

  after(async () => {
    await browser?.close();
    server?.kill();
    rmSync(root, { recursive: true, force: true });
  });

  const tabs = () =>
    browser.evaluate<{ names: string[]; current: string }>(`({
      names: [...document.querySelectorAll('main nav[aria-label="Activity views"] a')].map((a) => a.textContent.trim()),
      current: document.querySelector('main nav[aria-label="Activity views"] a[aria-current="page"]')?.textContent.trim(),
    })`);

  test("Runs holds 25 assets of 300 runs, each with its picture, and 25 more on demand", async () => {
    await browser.open(`${base}/p/orchard/activity`, RUNS_READY);
    assert.deepEqual(await tabs(), { names: ["Runs", "Findings", "Machine and spend"], current: "Runs" });
    const first = await browser.evaluate<{ rows: number; pictures: number; runs: number; controls: number }>(`({
      rows: document.querySelectorAll('#runs .run-asset').length,
      pictures: document.querySelectorAll('#runs .run-asset .pic').length,
      runs: document.querySelectorAll('#runs li.run').length,
      controls: document.querySelectorAll(${JSON.stringify(CONTROLS)}).length,
    })`);
    assert.deepEqual(first, { ...first, rows: 25, pictures: 25, runs: 0 });
    assert.ok(first.controls < 60, `${first.controls} controls on the Runs tab`);
    assert.match(await browser.evaluate<string>("document.querySelector('#runs .run-asset').textContent"), /8 runs/);
    await browser.evaluate("document.querySelector('#runs [data-action=\"more-run-assets\"]').click()");
    await browser.until("document.querySelectorAll('#runs .run-asset').length === 40", "the other 15 assets");
    await browser.evaluate("document.querySelector('#runs .run-asset [data-action=\"toggle-run-asset\"]').click()");
    await browser.until(
      "document.querySelectorAll('#runs .run-asset li.run').length === 8",
      "the first asset's 8 runs",
    );
  });

  test("a link to one run opens it, even past the first 25 assets", async () => {
    await browser.open(
      `${base}/p/orchard/activity?run=${encodeURIComponent("prop_39|wave-3")}`,
      `document.querySelector('[data-run="prop_39|wave-3"] .steps')`,
    );
    const shown = await browser.evaluate<{ rows: number; top: number }>(`({
      rows: document.querySelectorAll('#runs .run-asset').length,
      top: document.querySelector('[data-run="prop_39|wave-3"]').getBoundingClientRect().top,
    })`);
    assert.equal(shown.rows, 40);
    assert.ok(shown.top >= 0 && shown.top < 900, `the run is ${shown.top} px down`);
  });

  test("a rented machine shows the share of its paid time in which the card computed, and where the rest went", async () => {
    await browser.open(`${base}/p/orchard/activity?tab=machine`, "document.querySelector('main .rental .paid-time')");
    assert.equal(
      await browser.evaluate<string>("document.querySelector('main .rental .paid-time').textContent.trim()"),
      "card computed 50 % of the paid time: start-up 0 s · load 5 min · compute 30 min · waiting 25 min · files moving 15 min",
    );
  });

  test("no counter label appears twice on Machine and spend", async () => {
    await browser.open(`${base}/p/orchard/activity?tab=machine`, MACHINE_READY);
    assert.deepEqual(
      await browser.evaluate<string[]>(
        "[...document.querySelectorAll('main .machine-summary .label')].map((l) => l.textContent.trim().toLowerCase())",
      ),
      ["spent on rented gpus", "local gpu", "runner"],
    );
    const labels = await browser.evaluate<string[]>(
      "[...document.querySelectorAll('main .card .label')].map((l) => l.textContent.replace(/\\s+/g, ' ').trim().toLowerCase())",
    );
    assert.deepEqual(
      labels.filter((label, i) => labels.indexOf(label) !== i),
      [],
    );
  });

  test("?tab=qa opens Findings and ?tab=machine opens Machine and spend", async () => {
    await browser.open(`${base}/p/orchard/activity?tab=qa`, "document.querySelector('main nav a[aria-current]')");
    assert.equal((await tabs()).current, "Findings");
    await browser.open(`${base}/p/orchard/activity?tab=machine`, MACHINE_READY);
    assert.equal((await tabs()).current, "Machine and spend");
  });

  test("Machine and spend holds the GPU and queue, the rented GPUs and the spend per account", async () => {
    await browser.open(`${base}/p/orchard/activity?tab=machine`, MACHINE_READY);
    const shown = await browser.evaluate<{ title: string; sections: string[]; spend: string[]; runs: boolean }>(`({
      title: document.querySelector('main h1').textContent.trim(),
      sections: [...document.querySelectorAll('main section[id]')].map((s) => s.id),
      spend: [...document.querySelectorAll('#rentals .account-spend li')].map((li) => li.textContent.replace(/\\s+/g, ' ').trim()),
      runs: !!document.querySelector('#runs'),
    })`);
    assert.equal(shown.title, "Activity");
    assert.deepEqual(shown.sections, ["rentals", "gpu"]);
    assert.equal(shown.runs, false);
    assert.equal(shown.spend.length, 2);
    assert.match(shown.spend[0] as string, /Studio.*\$36\.00 spent of \$40\.00/);
    assert.match(shown.spend[1] as string, /Spare.*\$0\.00 spent · off/);
  });

  test("old addresses and anchors land on their tab", async () => {
    for (const [from, tab, section] of [
      ["/runs", "Runs", "runs"],
      ["/activity#runs", "Runs", "runs"],
      ["/monitor", "Machine and spend", "gpu"],
      ["/overview", "Machine and spend", "gpu"],
      ["/activity#gpu", "Machine and spend", "gpu"],
      ["/activity#rentals", "Machine and spend", "rentals"],
    ] as const) {
      await browser.open(`${base}/p/orchard${from}`, `document.getElementById(${JSON.stringify(section)})`);
      assert.equal((await tabs()).current, tab, from);
      await browser.until(
        `(() => { const top = document.getElementById(${JSON.stringify(section)}).getBoundingClientRect().top; const bar = document.getElementById('bar').getBoundingClientRect().bottom; return top >= bar && top < innerHeight / 2 && (Math.abs(top - bar - 12) <= 8 || scrollY + innerHeight >= document.documentElement.scrollHeight - 1); })()`,
        `${from}: the ${section} section scrolled into view`,
      );
    }
  });

  test("the rail's machine panel is one pulse that opens Machine and spend", async () => {
    await browser.open(`${base}/p/orchard/assets`, "document.querySelector('#side .machine-pulse')");
    const pulse = await browser.evaluate<{ controls: number; label: string }>(`({
      controls: document.querySelectorAll('#side .side-foot a, #side .side-foot button').length,
      label: document.querySelector('#side .machine-pulse').getAttribute('aria-label'),
    })`);
    assert.equal(pulse.controls, 1);
    assert.match(pulse.label, /GPU .*rent.*runner/i);
    await browser.evaluate("document.querySelector('#side .machine-pulse').click()");
    await browser.until("document.querySelector('#rentals .account-spend li')", "Machine and spend");
    assert.equal((await tabs()).current, "Machine and spend");
  });

  test("a GPU rented while the page is open shows in Rentals and in its account's spend, with the ceiling warning", async () => {
    await browser.open(`${base}/p/orchard/activity?tab=machine`, MACHINE_READY);
    rentedPod(store, "b", "studio");
    await browser.until(
      "document.querySelector('#rentals .account-spend li')?.textContent.includes('$72.00') && document.querySelectorAll('#rentals .rental').length === 2",
      "the second pod and its spend",
      15000,
    );
    assert.ok(await browser.evaluate<boolean>("!!document.querySelector('#rentals .ceiling-warning')"));
  });

  test("the Pipeline page shows no rented GPU and no spend", async () => {
    await browser.open(`${base}/p/orchard/pipeline`, "document.querySelector('.workflow-simple')");
    assert.equal(
      await browser.evaluate<number>("document.querySelectorAll('main .spend-card, main .rentals').length"),
      0,
    );
  });
});
