import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { addBatch, batch, cli, makeWorld, stage, tempDir } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const DESKTOP = VIEWPORTS.find((v) => v.name === "desktop") as (typeof VIEWPORTS)[number];

function waitingProject() {
  const world = makeWorld();
  const concept = [stage("concept", { gate: "owner" }), stage("shape", { needs: ["concept"] })];
  assert.equal(addBatch(world, batch(world, "drafts", ["anvil", "bucket", "crate"], concept)).code, 0);
  assert.equal(cli(world, "run").code, 0);
  return world;
}

describe("the project switcher, and each project's state kept apart", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let dashboard: { server: ChildProcess; base: string };
  const switcher = "#bar .switcher";
  const rows = () =>
    browser.evaluate<{ name: string; counts: string; href: string; chip: boolean }[]>(
      `[...document.querySelectorAll('${switcher} .switcher-list a')].map((a) => ({ name: a.querySelector('b')?.textContent ?? '', counts: a.querySelector('.switcher-counts')?.textContent ?? '', href: a.getAttribute('href'), chip: !!a.querySelector('.project-chip') }))`,
    );

  before(async () => {
    const config = join(tempDir("dashboard-switcher"), "dashboard.json");
    writeFileSync(
      config,
      JSON.stringify({
        projects: [
          { id: "meadow", name: "Meadow", store: waitingProject().store },
          { id: "harbor", name: "Harbor", store: makeWorld().store },
        ],
      }),
    );
    dashboard = await startDashboard(["--config", config]);
    browser = await Browser.launch(chromium as string);
    await browser.viewport(DESKTOP);
  });

  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  test("the switcher sits at the top of the page beside the project's mark, with its name and colour, and opens from the keyboard", async () => {
    await browser.open(`${dashboard.base}/p/meadow/review`, "document.querySelector('.inbox')");
    const top = await browser.evaluate<{ first: string; name: string; chip: string }>(
      `({ first: [...document.querySelector('#bar').children].map((e) => e.className).join(" "), name: document.querySelector('${switcher} summary b').textContent, chip: getComputedStyle(document.querySelector('${switcher} summary .project-chip')).backgroundColor })`,
    );
    assert.match(top.first, /^project-mark switcher$/);
    assert.equal(top.name, "Meadow");
    assert.notEqual(top.chip, "rgba(0, 0, 0, 0)");
    await browser.evaluate(`document.querySelector('${switcher} summary').focus()`);
    await browser.key("Enter");
    await browser.until(`document.querySelector('${switcher}').open`, "the switcher opens on Enter");
    await browser.until(
      `[...document.querySelectorAll('${switcher} .switcher-counts')].filter((c) => c.textContent !== "…").length === 2`,
      "both projects' counts",
    );
    const listed = await rows();
    assert.deepEqual(
      listed.map((r) => [r.name, r.href, r.chip]),
      [
        ["Meadow", "/p/meadow/review", true],
        ["Harbor", "/p/harbor/review", true],
        ["New project", "/welcome", false],
      ],
    );
    const hues = await browser.evaluate<number[]>(
      `[...document.querySelectorAll('${switcher} .switcher-list .project-chip')].map((c) => Number(c.style.getPropertyValue('--chip-hue')))`,
    );
    const apart = Math.abs((hues[0] ?? 0) - (hues[1] ?? 0)) % 360;
    assert.ok(Math.min(apart, 360 - apart) >= 30, `each project has its own colour: ${hues.join(", ")}`);
    assert.equal(
      await browser.evaluate<boolean>(`document.activeElement === document.querySelector('${switcher} summary')`),
      true,
      "focus stays on the switcher once its counts arrive",
    );
    assert.match(listed[0]?.counts ?? "", /3 waiting/);
    assert.match(listed[1]?.counts ?? "", /nothing waits/);
    await browser.key("Escape");
    await browser.until(`!document.querySelector('${switcher}').open`, "Escape closes the switcher");
  });

  test("switching keeps the kind of page, and the tab names the project", async () => {
    await browser.open(`${dashboard.base}/p/meadow/review`, "document.querySelector('.inbox')");
    assert.match(await browser.evaluate<string>("document.title"), /^\(3 waiting for you\) Review · Meadow · /);
    await browser.evaluate(`document.querySelector('${switcher} summary').click()`);
    await browser.until(`document.querySelector('${switcher}').open`, "the switcher opens on a click");
    await browser.evaluate(`document.querySelector('${switcher} a[href="/p/harbor/review"]').click()`);
    await browser.until(`location.pathname === "/p/harbor/review"`, "Harbor's Review");
    await browser.until(`document.querySelector('${switcher} summary b')?.textContent === "Harbor"`, "Harbor named");
    assert.match(await browser.evaluate<string>("document.title"), /^Review · Harbor · /);
    assert.equal(
      await browser.evaluate<string>(
        `document.querySelector('#side .side-nav a[href$="/review"] .count')?.textContent ?? "no badge"`,
      ),
      "no badge",
      "Harbor's own Review count, none at zero, not Meadow's 3",
    );
  });

  test("a view chosen in one project does not follow you to another", async () => {
    const toggle = "document.querySelector('#workflow-toggle')";
    await browser.open(`${dashboard.base}/p/harbor/pipeline`, toggle);
    await browser.evaluate(`localStorage.clear(); localStorage.setItem("workflow-view", "steps")`);
    await browser.open(`${dashboard.base}/p/meadow/pipeline`, "document.querySelector('.graph-node')");
    assert.equal(await browser.evaluate<string | null>(`localStorage.getItem("workflow-view")`), null);
    await browser.evaluate(`document.querySelector('[data-action="workflow-simple"]').click()`);
    await browser.open(`${dashboard.base}/p/meadow/pipeline`, toggle);
    await browser.evaluate(`document.querySelector('[data-action="workflow-steps"]').click()`);
    await browser.until("document.querySelector('.graph-node')", "Meadow shows its steps");
    await browser.open(`${dashboard.base}/p/harbor/pipeline`, toggle);
    assert.equal(
      await browser.evaluate<string>(`${toggle}.dataset.action`),
      "workflow-steps",
      "Harbor opens on stages",
    );
    await browser.open(`${dashboard.base}/p/meadow/pipeline`, "document.querySelector('.graph-node')");
  });

  test("Settings says which sections are this project's and which every project shares", async () => {
    await browser.open(`${dashboard.base}/p/meadow/settings#compute`, "document.querySelector('.settings-nav')");
    assert.equal(
      await browser.evaluate<string>(
        `document.querySelector('${switcher} a[href^="/p/harbor/"]').getAttribute('href')`,
      ),
      "/p/harbor/settings/rental",
      "switching keeps the section",
    );
    const groups = await browser.evaluate<[string, string[]][]>(
      `[...document.querySelectorAll('.settings-nav [data-scope]')].map((g) => [g.querySelector('h2').textContent, [...g.querySelectorAll('a b')].map((b) => b.textContent)])`,
    );
    assert.equal(groups[0]?.[0], "This project · Meadow");
    assert.ok(groups[0]?.[1].includes("Pipeline") && groups[0]?.[1].includes("Gates"));
    assert.equal(groups[1]?.[0], "All projects");
    assert.deepEqual(groups[1]?.[1], ["GPU rental", "Projects", "Agents and access"]);
  });
});
