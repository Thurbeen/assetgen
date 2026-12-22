import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { makeWorld, tempDir } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();

const EMPTY_STATE = `(() => {
  const empty = document.querySelector("#main .empty-state");
  if (!empty) return null;
  const visible = (e) => { const r = e.getBoundingClientRect(); return r.width > 1 && r.height > 1 && getComputedStyle(e).display !== "none"; };
  return {
    title: empty.querySelector(".empty-title")?.textContent.trim() ?? "",
    sentences: [...empty.querySelectorAll("p")].map((p) => p.textContent.trim()),
    controls: [...empty.querySelectorAll("a, button")].filter(visible).map((c) => c.textContent.trim()),
    drawn: Boolean(empty.querySelector(".empty-ring svg")),
    counts: [...document.querySelectorAll("#app .count, #app [data-waiting-count]")].filter(visible).map((c) => c.textContent.trim()),
    offCentre: (() => {
      const r = empty.getBoundingClientRect();
      const above = empty.previousElementSibling?.getBoundingClientRect().bottom ?? 0;
      const bar = document.querySelector("#side").getBoundingClientRect().top;
      const below = bar > 0 ? bar : innerHeight;
      return Math.round(Math.abs((r.top + r.bottom) / 2 - (above + below) / 2));
    })(),
  };
})()`;

type EmptyState = {
  title: string;
  sentences: string[];
  controls: string[];
  drawn: boolean;
  counts: string[];
  offCentre: number;
};

describe("the three empty states", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let dashboard: { server: ChildProcess; base: string };

  before(async () => {
    const root = tempDir("dashboard-empty");
    const fleet = join(root, "fleet");
    writeFileSync(fleet, "#!/bin/sh\necho '[]'\n");
    chmodSync(fleet, 0o755);
    const config = join(root, "dashboard.json");
    writeFileSync(
      config,
      JSON.stringify({
        projects: [{ id: "meadow", name: "Quiet Meadow", store: makeWorld().store }],
        fleet: { command: [fleet], labels: { step: "example/step" }, orchestration: true },
      }),
    );
    dashboard = await startDashboard(["--config", config]);
    browser = await Browser.launch(chromium as string);
  });

  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  const cases = [
    ["Review at zero", "/review", "location.pathname === '/p/meadow/pipeline'"],
    ["a project with no asset", "/assets", "location.pathname === '/p/meadow/pipeline'"],
    ["Agents with no agent", "/agents", "document.querySelector('#main .spawn')"],
  ] as const;

  for (const viewport of [VIEWPORTS[0], VIEWPORTS[2]] as Viewport[])
    for (const [what, path, followed] of cases)
      test(`${what} draws one sentence and one button at ${viewport.name}`, async () => {
        await browser.viewport(viewport);
        await browser.open(`${dashboard.base}/p/meadow${path}`, "document.querySelector('#main .empty-state')");
        const shown = await browser.evaluate<EmptyState>(EMPTY_STATE);
        assert.ok(shown.title, "a title");
        assert.ok(shown.drawn, "a drawing");
        assert.equal(shown.sentences.length, 1, `one sentence: ${shown.sentences.join(" | ")}`);
        assert.match(shown.sentences[0] as string, /^[^.!?]+[.!?]$/, "the text is one sentence");
        assert.equal(shown.controls.length, 1, `one button: ${shown.controls.join(" | ")}`);
        assert.ok(shown.offCentre <= 40, `the empty state sits mid-screen, ${shown.offCentre}px off centre`);
        if (path === "/review") assert.deepEqual(shown.counts, [], "no badge count at zero");
        await browser.evaluate(`document.querySelector("#main .empty-state :is(a, button)").click()`);
        await browser.until(followed, `${what}: its button leads on`);
        if (path === "/agents") {
          await browser.evaluate(`document.querySelector('[data-action="spawn-close"]').click()`);
          await browser.until(
            "document.querySelector('#main .empty-state')",
            "closing the spawn panel brings the empty state back",
          );
        }
      });
});
