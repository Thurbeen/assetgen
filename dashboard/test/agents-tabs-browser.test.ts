import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { addBatch, batch, cli, makeWorld, stage, tempDir } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const DESKTOP = VIEWPORTS[0] as Viewport;
const PHONE = VIEWPORTS[2] as Viewport;
const SEVEN_PLACES = ["Ideas", "Pipeline", "Review", "Assets", "Agents", "Activity", "Settings"];

const VISIBLE = `(e) => { const r = e.getBoundingClientRect(); return r.width > 1 && r.height > 1 && getComputedStyle(e).visibility !== "hidden"; }`;

const CORAL = `(() => {
  const visible = ${VISIBLE};
  const probe = document.createElement("i");
  probe.style.color = "var(--coral)";
  document.body.append(probe);
  const tone = getComputedStyle(probe).color;
  probe.remove();
  const ownText = (e) => [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
  const wears = (e) => { const s = getComputedStyle(e); return s.backgroundColor === tone || (s.color === tone && ownText(e)) || (s.borderTopColor === tone && parseFloat(s.borderTopWidth) > 0); };
  const coral = [...document.querySelectorAll("body *")].filter(visible).filter(wears);
  return coral.filter((e) => !coral.some((outer) => outer !== e && outer.contains(e))).map((e) => e.textContent.trim());
})()`;

const AGENT_FOLDS = `[...document.querySelectorAll(".pf-doors")].map((doors) => {
  const fold = doors.closest("details");
  return { closed: Boolean(fold) && !fold.open, label: fold?.querySelector(":scope > summary")?.textContent.trim() ?? "", shared: Boolean(fold?.matches(".agents-fold")), nested: Boolean(fold?.parentElement?.closest("details")) };
})`;

type Fold = { closed: boolean; label: string; shared: boolean; nested: boolean };

function emptyFleet() {
  const command = join(tempDir("dashboard-agents-tabs-fleet"), "fleet");
  writeFileSync(command, "#!/bin/sh\necho '[]'\n");
  chmodSync(command, 0o755);
  return { command: [command], labels: { step: "example/step" }, orchestration: true };
}

function gatedProject() {
  const world = makeWorld();
  const gated = [stage("concept", { gate: "owner" }), stage("shape", { needs: ["concept"] })];
  assert.equal(addBatch(world, batch(world, "drafts", ["anvil", "bucket"], gated)).code, 0);
  assert.equal(cli(world, "run").code, 0);
  return world;
}

describe("Agents with two tabs, Capabilities inside it, and closed agent panels", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let dashboard: { server: ChildProcess; base: string };
  let project: string;

  before(async () => {
    const config = join(tempDir("dashboard-agents-tabs"), "dashboard.json");
    writeFileSync(
      config,
      JSON.stringify({
        projects: [{ id: "meadow", name: "Quiet Meadow", store: gatedProject().store }],
        fleet: emptyFleet(),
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

  for (const viewport of [DESKTOP, PHONE])
    test(`the menu holds seven places and no Capabilities at ${viewport.name}`, async () => {
      await browser.viewport(viewport);
      await browser.open(`${project}/agents`, "document.querySelector('#main .empty-state')");
      const places = await browser.evaluate<string[]>(
        `[...document.querySelectorAll('nav[aria-label="Places"] a[data-entry]')].filter(${VISIBLE}).map((a) => a.dataset.entry)`,
      );
      if (viewport === DESKTOP) assert.deepEqual(places, SEVEN_PLACES);
      else assert.ok(!places.includes("Capabilities") && places.length <= 7, places.join(" | "));
      const tabs = await browser.evaluate<string[]>(
        `[...document.querySelectorAll('#main nav[aria-label="Agents views"] a')].filter(${VISIBLE}).map((a) => a.textContent.trim())`,
      );
      assert.deepEqual(tabs, ["Agents", "What agents can do"]);
    });

  test("/capabilities lands on the What agents can do tab of Agents, with every capability", async () => {
    await browser.viewport(DESKTOP);
    await browser.open(`${project}/capabilities`, "document.querySelector('.cap-row')");
    assert.equal(
      await browser.evaluate<string>("location.pathname + location.search"),
      "/p/meadow/agents?tab=capabilities",
    );
    assert.equal(
      await browser.evaluate<string>(
        `document.querySelector('#main nav[aria-label="Agents views"] [aria-current="page"]')?.textContent.trim()`,
      ),
      "What agents can do",
    );
    assert.equal(
      await browser.evaluate<string>(
        `document.querySelector('nav[aria-label="Places"] [aria-current="page"]')?.dataset.entry`,
      ),
      "Agents",
    );
    assert.ok((await browser.evaluate<number>("document.querySelectorAll('.cap-row').length")) > 20);
    assert.deepEqual(await browser.evaluate<string[]>(CORAL), ["New agent"], "New agent is the one coral control");
    await browser.evaluate(`document.querySelector('#main nav[aria-label="Agents views"] a').click()`);
    await browser.until("document.querySelector('#main .empty-state')", "the Agents tab opens the agents");
    assert.equal(await browser.evaluate<string>("location.pathname + location.search"), "/p/meadow/agents");
  });

  for (const viewport of [DESKTOP, PHONE])
    test(`Agents with no agent shows one sentence and one coral button at ${viewport.name}`, async () => {
      await browser.viewport(viewport);
      await browser.open(`${project}/agents`, "document.querySelector('#main .empty-state')");
      const outside = await browser.evaluate<string[]>(
        `[...document.querySelectorAll('#main p, #main details, #main button, #main input')].filter(${VISIBLE}).filter((e) => !e.closest('.empty-state')).map((e) => e.textContent.trim())`,
      );
      assert.deepEqual(outside, [], "nothing but the empty state under the tabs");
      assert.deepEqual(await browser.evaluate<string[]>(CORAL), ["New agent"]);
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
    ["/settings/agents", "document.querySelector('.pf-doors')"],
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
