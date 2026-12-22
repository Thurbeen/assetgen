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

const SHOWN = `[...document.querySelectorAll('.cap-row:not([hidden])')].map((row) => row.dataset.capability)`;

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
      await browser.evaluate<string[]>(SHOWN),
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

  test("a search keeps the rows that match every word, and an area narrows them", async () => {
    await browser.evaluate(`(() => {
      const input = document.querySelector('#capability-search');
      input.value = "rerun params";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    assert.deepEqual(await browser.evaluate<string[]>(SHOWN), ["pipeline.rerun"]);
    assert.match(
      await browser.evaluate<string>(`document.querySelector('.place-crumb').textContent`),
      /capabilities · 1 of \d+ capabilities$/,
    );
    await browser.evaluate(`(() => {
      const input = document.querySelector('#capability-search');
      input.value = "";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector('[data-action="capability-area"][data-area="agents"]').click();
    })()`);
    assert.deepEqual(
      await browser.evaluate<string[]>(SHOWN),
      CAPABILITIES.filter((entry) => entry.area === "agents").map((entry) => entry.id),
    );
    assert.deepEqual(
      await browser.evaluate<string[]>(
        `[...document.querySelectorAll('.cap-group:not([hidden])')].map((g) => g.dataset.area)`,
      ),
      ["agents"],
    );
  });

  test("each command and route has its own copy button with the exact text", async () => {
    const copies = await browser.evaluate<string[]>(
      `[...document.querySelectorAll('.cap-row[data-capability="review.pick"] [data-action="capability-copy"]')].map((b) => b.dataset.copy)`,
    );
    assert.ok(copies.includes("thurcast gate pick ASSET ROUND DESIGN"), copies.join("\n"));
    assert.ok(copies.includes("POST /p/orchard/api/designs/pick"), copies.join("\n"));
  });
});
