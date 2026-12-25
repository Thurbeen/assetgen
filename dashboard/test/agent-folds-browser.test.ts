import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { addBatch, batch, cli, makeWorld, stage, tempDir } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const DESKTOP = VIEWPORTS[0] as Viewport;

const VISIBLE = `(e) => { const r = e.getBoundingClientRect(); return r.width > 1 && r.height > 1 && getComputedStyle(e).visibility !== "hidden"; }`;

const AGENT_FOLDS = `[...document.querySelectorAll(".pf-doors")].map((doors) => {
  const fold = doors.closest("details");
  return { closed: Boolean(fold) && !fold.open, label: fold?.querySelector(":scope > summary")?.textContent.trim() ?? "", shared: Boolean(fold?.matches(".agents-fold")), nested: Boolean(fold?.parentElement?.closest("details")) };
})`;

type Fold = { closed: boolean; label: string; shared: boolean; nested: boolean };

function gatedProject() {
  const world = makeWorld();
  const gated = [stage("concept", { gate: "owner" }), stage("shape", { needs: ["concept"] })];
  assert.equal(addBatch(world, batch(world, "drafts", ["anvil", "bucket"], gated)).code, 0);
  assert.equal(cli(world, "run").code, 0);
  return world;
}

describe("the For agents folds", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let dashboard: { server: ChildProcess; base: string };
  let project: string;

  before(async () => {
    const config = join(tempDir("dashboard-agent-folds"), "dashboard.json");
    writeFileSync(
      config,
      JSON.stringify({
        projects: [{ id: "meadow", name: "Quiet Meadow", store: gatedProject().store }],
      }),
    );
    dashboard = await startDashboard(["--config", config]);
    project = `${dashboard.base}/p/meadow`;
    browser = await Browser.launch(chromium as string);
  });

  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  const panels: [string, string, string?][] = [
    ["/review", "document.querySelector('.inbox-detail .pf-doors')"],
    ["/assets?asset=anvil&stage=concept", "document.querySelector('.pf-doors')"],
    [
      "/pipeline",
      "document.querySelector('.stage-panel .pf-doors')",
      "document.querySelector('.workflow-simple [data-row] [data-action=stage-pick]').click()",
    ],
    ["/settings/pipeline", "document.querySelector('.pf-doors')"],
    ["/settings/compute", "document.querySelector('.pf-doors')"],
    ["/settings/rental", "document.querySelector('.pf-doors')"],
    ["/settings/projects", "document.querySelector('.pf-doors')"],
    ["/settings/access", "document.querySelector('.pf-doors')"],
    ["/settings/style", "document.querySelector('.pf-doors')"],
  ];

  for (const [path, ready, select] of panels)
    test(`every For agents panel on ${path} is the one shared fold, closed at rest`, async () => {
      await browser.viewport(DESKTOP);
      await browser.open(`${project}${path}`, select ? "document.querySelector('.workflow-simple [data-row]')" : ready);
      if (select) {
        await browser.evaluate(select);
        await browser.until(ready, `${path}: the stage panel`);
      }
      const folds = await browser.evaluate<Fold[]>(AGENT_FOLDS);
      assert.ok(folds.length > 0, `${path}: a For agents panel`);
      for (const fold of folds)
        assert.deepEqual(
          fold,
          { closed: true, label: "For agents: file, command, route", shared: true, nested: false },
          path,
        );
      const last = `[...document.querySelectorAll(".agents-fold")].at(-1)`;
      await browser.evaluate(`${last}.querySelector(":scope > summary").click()`);
      await browser.until(`${last}.open && (${VISIBLE})(${last}.querySelector("pre"))`, `${path}: opens`);
      await browser.evaluate(`${last}.querySelector('[data-door="api"]').click()`);
      await browser.until(
        `${last}.open && ${last}.querySelector('[data-door="api"][aria-pressed="true"]')`,
        `${path}: stays open while a door is picked`,
      );
      assert.equal(
        await browser.evaluate<number>(`document.querySelectorAll(".agents-fold[open]").length`),
        1,
        `${path}: opening one panel leaves the others closed`,
      );
      assert.equal(
        await browser.evaluate<string>(
          `${last}.querySelector('[data-action="capability-copy"]').closest(".pf-doors").querySelector("pre").textContent`,
        ),
        await browser.evaluate<string>(`${last}.querySelector("pre").textContent`),
      );
    });

  test("a For agents panel opened just before a late answer redraws the page stays open", async () => {
    await browser.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        const ask = window.fetch;
        window.fetch = async (...asked) => {
          const res = await ask(...asked);
          if (!String(asked[0]).endsWith("/api/direction")) return res;
          const answer = await res.json();
          await new Promise((resolve) => { window.answerNow = resolve; });
          return { ok: res.ok, status: res.status, json: async () => answer };
        };
      })()`,
    });
    await browser.open(`${project}/settings/style`, "document.querySelector('.agents-fold') && window.answerNow");
    await browser.evaluate(`document.querySelector(".agents-fold > summary").click(); window.answerNow()`);
    await browser.until(`!/Loading/.test(document.querySelector(".style-facts").textContent)`, "the late answer");
    assert.equal(await browser.evaluate(`document.querySelector(".agents-fold").open`), true);
  });
});
