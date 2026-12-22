import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { AREAS, CAPABILITIES } from "../../core/src/capabilities.ts";
import { Browser, findChromium, VIEWPORTS } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();

const writeJson = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

const ALL_ROWS = `[...document.querySelectorAll('.cap-row')].map((row) => row.dataset.capability)`;
const SHOWN = `[...document.querySelectorAll('.cap-row')].filter((row) => row.checkVisibility()).map((row) => row.dataset.capability)`;

describe("the Capabilities page in a browser", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let root: string;
  let base: string;
  let server: ChildProcess;
  let browser: Browser;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "thurcast-capabilities-browser-"));
    writeJson(join(root, "orchard-store", "pear-crate", "manifest.json"), {});
    const config = join(root, "config", "dashboard.json");
    writeJson(config, {
      title: "Fixture",
      projects: [{ id: "orchard", name: "Orchard", store: join(root, "orchard-store") }],
    });
    ({ server, base } = await startDashboard(["--config", config], {
      env: { PATH: process.env.PATH ?? "", XDG_STATE_HOME: join(root, "state") },
    }));
    browser = await Browser.launch(chromium as string);
    await browser.viewport(VIEWPORTS[0] as (typeof VIEWPORTS)[number]);
    await browser.open(`${base}/p/orchard/capabilities`, "document.querySelector('.cap-row')");
  });

  after(async () => {
    await browser?.close();
    server?.kill();
    rmSync(root, { recursive: true, force: true });
  });

  test("every capability shows once, grouped by area, with its page, file, command and route", async () => {
    assert.deepEqual(
      await browser.evaluate<string[]>(ALL_ROWS),
      CAPABILITIES.map((entry) => entry.id).sort((a, b) => {
        const area = (id: string) => AREAS.indexOf(CAPABILITIES.find((entry) => entry.id === id)?.area ?? "pipeline");
        return area(a) - area(b);
      }),
    );
    assert.deepEqual(
      await browser.evaluate<string[]>(
        `[...document.querySelectorAll('.cap-group')].map((group) => group.dataset.area)`,
      ),
      [...AREAS],
    );
    const save = await browser.evaluate<Record<string, string>>(`(() => {
      const row = document.querySelector('.cap-row[data-capability="pipeline.save"]');
      const link = row.querySelector('a[data-nav]');
      return { href: link.getAttribute('href'), label: link.textContent, text: row.textContent };
    })()`);
    assert.equal(save.href, "/p/orchard/settings/pipeline");
    assert.equal(save.label, "Settings › Pipeline");
    assert.match(save.text ?? "", /_pipeline\/pipeline\.json/);
    assert.match(save.text ?? "", /pipeline save FILE/);
    assert.match(save.text ?? "", /POST pipeline/);
    assert.match(save.text ?? "", /new version/);
  });

  test("each area is a fold, the first open with three rows and a button for the rest", async () => {
    const pipeline = CAPABILITIES.filter((entry) => entry.area === AREAS[0]);
    assert.deepEqual(
      await browser.evaluate<string[]>(
        `[...document.querySelectorAll('.cap-group')].filter((g) => g.open).map((g) => g.dataset.area)`,
      ),
      [AREAS[0]],
    );
    assert.deepEqual(
      await browser.evaluate<string[]>(SHOWN),
      pipeline.slice(0, 3).map((entry) => entry.id),
    );
    assert.equal(
      await browser.evaluate<string>(
        `document.querySelector('.cap-group[open] [data-action="capability-more"]').textContent.trim()`,
      ),
      `Show ${pipeline.length - 3} more in Pipeline`,
    );
    assert.match(
      await browser.evaluate<string>(`document.querySelector('.place-lead').textContent`),
      new RegExp(`^${CAPABILITIES.length} things an agent can do`),
    );
    await browser.evaluate(`document.querySelector('.cap-group[open] [data-action="capability-more"]').click()`);
    await browser.until(
      `!document.querySelector('.cap-group[open] [data-action="capability-more"]:not([hidden])')`,
      "the rest shows",
    );
    assert.deepEqual(
      await browser.evaluate<string[]>(SHOWN),
      pipeline.map((entry) => entry.id),
    );
    await browser.evaluate(`document.querySelector('.cap-group[data-area="agents"] > summary').click()`);
    await browser.until(`document.querySelector('.cap-group[data-area="agents"]').open`, "the Agents area opens");
  });

  test("a search keeps the rows that match every word, across every area", async () => {
    await browser.evaluate(`(() => {
      const input = document.querySelector('#capability-search');
      input.value = "rerun params";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    assert.deepEqual(await browser.evaluate<string[]>(SHOWN), ["pipeline.rerun"]);
    assert.match(
      await browser.evaluate<string>(`document.querySelector('.place-lead').textContent`),
      new RegExp(`^1 of ${CAPABILITIES.length} things an agent can do`),
    );
    await browser.evaluate(`(() => {
      const input = document.querySelector('#capability-search');
      input.value = "fleet";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    const shown = await browser.evaluate<string[]>(SHOWN);
    assert.ok(shown.length > 3, shown.join(" "));
    assert.ok(
      shown.some((id) => id.startsWith("agents.")),
      shown.join(" "),
    );
    await browser.evaluate(`(() => {
      const input = document.querySelector('#capability-search');
      input.value = "";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
  });

  test("each command and route has its own copy button with the exact text", async () => {
    const copies = await browser.evaluate<string[]>(
      `[...document.querySelectorAll('.cap-row[data-capability="review.pick"] [data-action="capability-copy"]')].map((b) => b.dataset.copy)`,
    );
    assert.ok(copies.includes("thurcast gate pick ASSET ROUND DESIGN"), copies.join("\n"));
    assert.ok(copies.includes("POST /p/orchard/api/designs/pick"), copies.join("\n"));
  });
});
