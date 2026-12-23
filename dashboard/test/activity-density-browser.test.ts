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
const SIZES = ["desktop", "phone-360"] as const;
const viewport = (name: string) => VIEWPORTS.find((v) => v.name === name) as Viewport;
const ASSETS = Array.from({ length: 30 }, (_, i) => `crate_${String(i).padStart(2, "0")}`);
const KINDS = ["prop", "tile", "character"];
const VISIBLE = `(e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 1 && r.height > 1 && s.visibility !== "hidden" && s.display !== "none" && !e.closest("details:not([open]) > :not(summary)"); }`;
const ON_FIRST_SCREEN = `(e) => (${VISIBLE})(e) && e.getBoundingClientRect().top < innerHeight && e.getBoundingClientRect().bottom > 0`;
const SHOWN_TEXT = (selector: string) =>
  `[...document.querySelectorAll(${JSON.stringify(selector)})].filter(${VISIBLE}).map((e) => e.textContent.replace(/\\s+/g, " ").trim())`;
const FINDINGS_READY = "document.querySelector('.finding-row')";
const MACHINE_READY = "document.querySelector('#rentals .account-spend li') && document.querySelector('#gpu details')";
const PROJECTS_READY = "document.querySelector('.project-row')";

const writeJson = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

describe("Activity and Projects and storage at the mock-up's density, in a browser", {
  skip: chromium ? false : "no Chromium found",
}, () => {
  let root: string;
  let base: string;
  let server: ChildProcess;
  let browser: Browser;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "thurcast-density-"));
    const world = makeWorld();
    assert.equal(addBatch(world, batch(world, "wave-0", ASSETS, [stage("shape")])).code, 0);
    writeJson(join(world.store, "_pipeline", "coverage.json"), {
      total: 30,
      covered: 20,
      partial: 4,
      missing: 6,
      rows: ASSETS.map((id, i) => ({
        id,
        kind: KINDS[i % 3],
        status: i < 20 ? "covered" : i < 24 ? "partial" : "missing",
        round: "m1",
      })),
    });
    const findings = join(root, "qa", "findings.json");
    writeJson(
      findings,
      ASSETS.map((asset, n) => ({
        id: `finding-${n}`,
        asset,
        kind: KINDS[n % 3],
        view: "left",
        round: "m1",
        severity: ["major", "medium", "minor"][n % 3],
        status: n < 22 ? "requested" : "closed",
        pass: 1,
        what:
          n === 0
            ? `the back view lost its handle ${"and the rim drifts off the palette ".repeat(12)}`
            : "the back view lost its handle",
        fix: `redraw the handle of ${asset}`,
      })),
    );
    writeJson(join(world.store, "_pipeline", "settings.json"), {
      version: 3,
      rentals: {
        ceiling: 60,
        accounts: [
          { id: "studio", provider: "runpod", label: "Studio", enabled: true, ceiling: 40 },
          { id: "spare", provider: "runpod", label: "Spare", enabled: false },
        ],
        order: ["studio", "spare"],
      },
    });
    const meadow = makeWorld().store;
    const config = join(root, "config", "dashboard.json");
    writeJson(config, {
      title: "Fixture",
      projects: [
        {
          id: "orchard",
          name: "Orchard",
          store: world.store,
          profile: "orchard-look",
          qa: { findings },
          progress: { coverage: "_pipeline/coverage.json" },
        },
        { id: "meadow", name: "Meadow", store: meadow },
      ],
      device: { sample_seconds: 1, nvidia_smi: ["nvidia-smi-is-not-installed-here"] },
    });
    ({ server, base } = await startDashboard(["--config", config], {
      env: {
        PATH: process.env.PATH ?? "",
        XDG_STATE_HOME: join(root, "state"),
        THURCAST_SECRET_TOOL: "/nonexistent/secret-tool",
      },
    }));
    browser = await Browser.launch(chromium as string);
  });

  after(async () => {
    await browser?.close();
    server?.kill();
    rmSync(root, { recursive: true, force: true });
  });

  const subtitle = () =>
    browser.evaluate<string>("document.querySelector('main .head-counts')?.textContent.trim() ?? ''");

  for (const size of SIZES) {
    test(`Findings reads "22 findings are open." and lists compact rows that open their card, ${size}`, async () => {
      await browser.viewport(viewport(size));
      await browser.open(`${base}/p/orchard/activity?tab=qa`, FINDINGS_READY);
      assert.equal(await subtitle(), "22 findings are open.");
      const rows = await browser.evaluate<number>(
        `[...document.querySelectorAll('.finding-row')].filter(${ON_FIRST_SCREEN}).length`,
      );
      assert.ok(rows >= (size === "desktop" ? 7 : 4), `${rows} findings on the first screen`);
      assert.ok(
        await browser.evaluate<boolean>("document.documentElement.scrollWidth <= innerWidth"),
        "a long finding stays inside the page width",
      );
      assert.deepEqual(await browser.evaluate<string[]>(SHOWN_TEXT('[role="group"][aria-label="Status"] button')), [
        "Open 22",
        "Closed 8",
        "Accepted 0",
      ]);
      assert.deepEqual(await browser.evaluate<string[]>(SHOWN_TEXT('[data-filter="severity"]')), []);
      assert.deepEqual(await browser.evaluate<string[]>(SHOWN_TEXT(".finding-row .kv")), []);
      await browser.evaluate("document.querySelector('.finding-filters > summary').click()");
      assert.equal((await browser.evaluate<string[]>(SHOWN_TEXT('[data-filter="severity"]'))).length, 3);
      assert.equal(
        (await browser.evaluate<string[]>(SHOWN_TEXT('[data-filter="status"][data-value="all"]'))).length,
        1,
      );
      await browser.evaluate("document.querySelector('.finding-row > summary').click()");
      assert.match(
        (await browser.evaluate<string[]>(SHOWN_TEXT(".finding-row .kv"))).join(""),
        /redraw the handle of crate_21/,
      );
    });

    test(`Machine and spend shows three cards and folds the rest, coverage and device details included, ${size}`, async () => {
      await browser.viewport(viewport(size));
      await browser.open(`${base}/p/orchard/activity?tab=machine`, MACHINE_READY);
      assert.equal(await subtitle(), "The machines and what they cost.");
      assert.deepEqual(
        await browser
          .evaluate<string[]>(SHOWN_TEXT("main .machine-summary .label"))
          .then((l) => l.map((x) => x.toLowerCase())),
        ["spent on rented gpus", "local gpu", "runner"],
      );
      assert.deepEqual(await browser.evaluate<string[]>(SHOWN_TEXT("main .machine-fold > summary")), [
        "Rented GPUs and spend per account",
        "GPU and queue",
        "Coverage by kind",
        "Device details",
      ]);
      assert.deepEqual(await browser.evaluate<string[]>(SHOWN_TEXT("main .machine-fold[open] > summary")), []);
      assert.deepEqual(await browser.evaluate<string[]>(SHOWN_TEXT("main table.kinds")), []);
      await browser.evaluate(
        "[...document.querySelectorAll('main .machine-fold > summary')].find((s) => s.textContent.includes('Coverage')).click()",
      );
      assert.match((await browser.evaluate<string[]>(SHOWN_TEXT("main table.kinds"))).join(""), /character/);
      await browser.evaluate(
        "[...document.querySelectorAll('main .machine-fold > summary')].find((s) => s.textContent.includes('Device')).click()",
      );
      await browser.until(`[...document.querySelectorAll('main .device .card')].some(${VISIBLE})`, "the device cards");
    });
  }

  test("an old #rentals anchor opens the rented GPUs fold with the spend per account", async () => {
    await browser.viewport(viewport("desktop"));
    await browser.open(`${base}/p/orchard/activity#rentals`, MACHINE_READY);
    assert.equal(
      (await browser.evaluate<string[]>(SHOWN_TEXT("#rentals .account-spend li"))).length,
      2,
      "both accounts in view",
    );
  });

  test("a fold the #rentals anchor opened stays closed once closed, after a repaint", async () => {
    await browser.viewport(viewport("desktop"));
    await browser.open(`${base}/p/orchard/activity#rentals`, MACHINE_READY);
    await browser.evaluate(
      "(() => { const fold = document.querySelector('#rentals details'); fold.open = false; window.before = fold; })()",
    );
    await browser.until("!window.before.isConnected", "a live update to repaint the page", 20000);
    assert.equal(await browser.evaluate<boolean>("document.querySelector('#rentals details').open"), false);
  });

  for (const size of SIZES)
    test(`Projects and storage gives each project one untoned row with its store and size, the profile behind Edit, ${size}`, async () => {
      await browser.viewport(viewport(size));
      await browser.open(`${base}/p/orchard/settings/projects`, PROJECTS_READY);
      const rows = await browser.evaluate<{ text: string; tone: string }[]>(
        `[...document.querySelectorAll('.project-row')].map((r) => ({ text: r.textContent.replace(/\\s+/g, " "), tone: getComputedStyle(r).backgroundColor }))`,
      );
      assert.equal(rows.length, 2);
      for (const row of rows) {
        assert.match(row.text, /\d+ assets?|the store is missing/);
        assert.equal(row.tone, "rgba(0, 0, 0, 0)", "a row rests without tone");
      }
      assert.deepEqual(await browser.evaluate<string[]>(SHOWN_TEXT(".project-row .project-profile")), []);
      await browser.evaluate(
        `document.querySelector('.project-row[data-project="orchard"] details > summary').click()`,
      );
      assert.match(
        (await browser.evaluate<string[]>(SHOWN_TEXT(".project-row .project-profile"))).join(""),
        /orchard-look/,
      );
    });
});
