import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { tempDir } from "../../core/test/runner/support.ts";
import { liveStore } from "../../core/test/live-store.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const SIZES = VIEWPORTS.filter((v) => v.name === "desktop" || v.name === "phone-360") as Viewport[];

describe("A page whose main action cannot run", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let dashboard: { server: ChildProcess; base: string };

  before(async () => {
    const config = join(tempDir("dashboard-runner-away"), "dashboard.json");
    const { store } = liveStore();
    writeFileSync(join(store, "_pipeline", "approvals.json"), JSON.stringify({ version: 1, entries: [] }));
    writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", name: "Demo", store }] }));
    dashboard = await startDashboard(["--config", config]);
    browser = await Browser.launch(chromium as string);
  });

  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  test("Approve stays the one coral control, disabled, with the reason beside it", async () => {
    const inbox = (await (await fetch(`${dashboard.base}/p/demo/api/inbox`)).json()) as { total: number };
    assert.ok(inbox.total > 0, "the store has decisions waiting");
    for (const size of SIZES) {
      await browser.viewport(size);
      await browser.open(`${dashboard.base}/p/demo/review`, "document.querySelector('.inbox-detail h2')");
      await browser.until("document.querySelector('.inbox-detail .note, .inbox-detail .rv-decide')", "the decision");
      const approve = await browser.evaluate<Record<string, unknown>>(`(() => {
        const button = document.querySelector('.inbox-detail .btn.approve');
        if (!button) return { missing: true };
        const r = button.getBoundingClientRect();
        return {
          text: button.textContent.trim(),
          coral: getComputedStyle(button).backgroundColor,
          disabled: button.disabled,
          reason: document.getElementById(button.getAttribute('aria-describedby'))?.textContent ?? '',
          onFirstScreen: r.bottom <= innerHeight,
        };
      })()`);
      assert.deepEqual(
        approve,
        {
          text: "Approve",
          coral: "rgb(255, 95, 82)",
          disabled: true,
          reason: "The runner is not reachable, so nothing can be decided now.",
          onFirstScreen: true,
        },
        size.name,
      );
      assert.equal(
        await browser.evaluate<number>(
          `[...document.querySelectorAll('#main *')].filter((e) => getComputedStyle(e).backgroundColor === 'rgb(255, 95, 82)').length`,
        ),
        1,
        `${size.name}: Approve is the only coral control`,
      );
    }
  });

  for (const [tab, save] of [
    ["", "[data-action=pipeline-save]"],
    ["?tab=fields", ".pf-save"],
  ] as const)
    test(`the read-only Pipeline${tab ? " All fields" : ""} keeps its save coral, disabled, with the reason`, async () => {
      await browser.viewport(SIZES[0]);
      await browser.open(`${dashboard.base}/p/demo/settings/pipeline${tab}`, `document.querySelector('${save}')`);
      const button = await browser.evaluate<Record<string, unknown>>(`(() => {
        const button = document.querySelector('${save}');
        return {
          coral: getComputedStyle(button).backgroundColor,
          disabled: button.disabled,
          reason: /not a runner store/.test(document.getElementById(button.getAttribute('aria-describedby'))?.textContent ?? ''),
          notes: document.querySelectorAll('#pipeline-read-only').length,
        };
      })()`);
      assert.deepEqual(button, { coral: "rgb(255, 95, 82)", disabled: true, reason: true, notes: 1 });
    });

  test("GPU rental without the right to act keeps Change the ceiling coral, disabled, with the reason", async () => {
    await browser.viewport(SIZES[0]);
    await browser.open(`${dashboard.base}/p/demo/settings/rental`, "document.querySelector('.rental-ceiling')");
    const ceiling = await browser.evaluate<Record<string, unknown>>(`(() => {
      const button = document.querySelector('.rental-ceiling');
      return {
        coral: getComputedStyle(button).backgroundColor,
        disabled: button.disabled,
        reason: document.getElementById(button.getAttribute('aria-describedby'))?.textContent ?? '',
      };
    })()`);
    assert.deepEqual(ceiling, {
      coral: "rgb(255, 95, 82)",
      disabled: true,
      reason:
        "Changing it needs an allowed tailnet login or the dashboard secret, and a dashboard config file to write.",
    });
  });
});
