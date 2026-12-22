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
const ACTIVITY_READY = "document.querySelector('#rentals .account-spend li')";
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
    jobs: 0,
    sampled: { model_load: 0, compute: 0, waiting: 0 },
  });

describe("the Activity page, in a browser", { skip: chromium ? false : "no Chromium found" }, () => {
  let root: string;
  let base: string;
  let server: ChildProcess;
  let browser: Browser;
  let store: string;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "thurcast-activity-"));
    ({ store } = makeWorld());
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

  test("one page holds the runs, the GPU and queue, and the rented GPUs with spend per account", async () => {
    await browser.open(`${base}/p/orchard/activity`, ACTIVITY_READY);
    const shown = await browser.evaluate<{ title: string; sections: string[]; spend: string[]; style: boolean }>(`({
      title: document.querySelector('main h1').textContent.trim(),
      sections: [...document.querySelectorAll('main section[id]')].map((s) => s.id),
      spend: [...document.querySelectorAll('#rentals .account-spend li')].map((li) => li.textContent.replace(/\\s+/g, ' ').trim()),
      style: !!document.querySelector('main a[href$="/settings/style"]'),
    })`);
    assert.equal(shown.title, "Activity");
    assert.deepEqual(shown.sections, ["runs", "gpu", "rentals"]);
    assert.equal(shown.spend.length, 2);
    assert.match(shown.spend[0] as string, /Studio.*\$36\.00 spent of \$40\.00/);
    assert.match(shown.spend[1] as string, /Spare.*\$0\.00 spent · off/);
    assert.ok(shown.style, "the style and palette proposals are a link to their settings page");
  });

  test("no counter label appears twice on the page", async () => {
    await browser.open(`${base}/p/orchard/activity`, ACTIVITY_READY);
    const labels = await browser.evaluate<string[]>(
      "[...document.querySelectorAll('main .card .label')].map((l) => l.textContent.replace(/\\s+/g, ' ').trim())",
    );
    assert.deepEqual(
      labels.filter((label, i) => labels.indexOf(label) !== i),
      [],
    );
    for (const gone of ["Human review", "To review", "Runs"]) assert.ok(!labels.includes(gone), gone);
  });

  test("/runs, /monitor and /overview land on their section of Activity", async () => {
    for (const [from, section] of [
      ["/runs", "runs"],
      ["/monitor", "gpu"],
      ["/overview", "gpu"],
    ] as const) {
      await browser.open(`${base}/p/orchard${from}`, ACTIVITY_READY);
      assert.deepEqual(await browser.evaluate<string[]>("[location.pathname, location.hash]"), [
        "/p/orchard/activity",
        `#${section}`,
      ]);
      await browser.until(
        `Math.abs(document.getElementById(${JSON.stringify(section)}).getBoundingClientRect().top) < 40`,
        `${from}: the ${section} section at the top of the window`,
      );
    }
  });

  test("a GPU rented while the page is open shows in Rentals and in its account's spend, with the ceiling warning", async () => {
    await browser.open(`${base}/p/orchard/activity`, ACTIVITY_READY);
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
      await browser.evaluate<number>(
        "document.querySelectorAll('main .spend-card, main .rentals, main [data-pod]').length",
      ),
      0,
    );
  });
});
