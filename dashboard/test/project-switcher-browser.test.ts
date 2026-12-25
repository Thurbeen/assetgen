import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { scratchFolder, writePng } from "../../core/test/mesh/shapes.ts";
import { addBatch, batch, cli, makeWorld, stage, tempDir } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const viewport = (name: string) => VIEWPORTS.find((v) => v.name === name) as (typeof VIEWPORTS)[number];
const DESKTOP = viewport("desktop");
const PHONE = viewport("phone-360");

const CORAL_IN = (scope: string) => `(() => {
  const probe = document.createElement("i");
  probe.style.color = "var(--coral)";
  document.body.append(probe);
  const tone = getComputedStyle(probe).color;
  probe.remove();
  const shown = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== "hidden"; };
  const ownText = (e) => [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
  const wears = (e) => { const s = getComputedStyle(e); return s.backgroundColor === tone || (s.color === tone && ownText(e)) || (s.borderTopColor === tone && parseFloat(s.borderTopWidth) > 0); };
  return [...document.querySelectorAll("${scope} *")].filter(shown).filter(wears).map((e) => e.textContent.trim());
})()`;

function imageQaPassed(store: string, qa: string) {
  const front = writePng(scratchFolder(), "front", 32, 32, (x, y) => [x * 6, y * 6, 160, 255]);
  mkdirSync(join(store, "gourd", "concept", "g1"), { recursive: true });
  writeFileSync(join(store, "gourd", "concept", "g1", "concept.png"), readFileSync(front));
  writeFileSync(
    join(store, "gourd", "manifest.json"),
    JSON.stringify({ rounds: { g1: { stages: { concept: { files: { "concept/g1/concept.png": "sha-g1" } } } } } }),
  );
  writeFileSync(
    join(store, "_pipeline", "coverage.json"),
    JSON.stringify({ rows: [{ id: "gourd", kind: "prop", status: "covered", round: "g1", present: ["front"] }] }),
  );
  writeFileSync(join(qa, "index-1.json"), JSON.stringify([{ asset: "gourd", view: "front", round: "g1" }]));
}

function waitingProject() {
  const world = makeWorld();
  const concept = [stage("concept", { gate: "owner" }), stage("shape", { needs: ["concept"] })];
  assert.equal(addBatch(world, batch(world, "drafts", ["anvil", "bucket", "crate"], concept)).code, 0);
  assert.equal(cli(world, "run").code, 0);
  const qa = tempDir("dashboard-switcher-qa");
  imageQaPassed(world.store, qa);
  return {
    id: "meadow",
    name: "Meadow",
    store: world.store,
    progress: { coverage: "_pipeline/coverage.json" },
    qa: { reviewed: join(qa, "index-*.json") },
  };
}

describe("the project switcher, and each project's state kept apart", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let dashboard: { server: ChildProcess; base: string };
  const switcher = "#bar .switcher";
  const rows = () =>
    browser.evaluate<{ name: string; counts: string; href: string; mark: string; pictures: number }[]>(
      `[...document.querySelectorAll('${switcher} .switcher-list a')].map((a) => ({ name: a.querySelector('b')?.textContent ?? '', counts: a.querySelector('.switcher-counts')?.textContent ?? '', href: a.getAttribute('href'), mark: a.querySelector('.project-mark')?.textContent ?? '', pictures: a.querySelectorAll('.switcher-shelf img').length }))`,
    );

  before(async () => {
    const config = join(tempDir("dashboard-switcher"), "dashboard.json");
    writeFileSync(
      config,
      JSON.stringify({
        projects: [waitingProject(), { id: "harbor", name: "Harbor", store: makeWorld().store }],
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
    await browser.open(`${dashboard.base}/p/meadow/review`, "document.querySelector('.rv')");
    const top = await browser.evaluate<{ first: string; name: string; chip: string }>(
      `({ first: [...document.querySelector('#bar').children].map((e) => e.className).join(" "), name: document.querySelector('${switcher} summary b').textContent, chip: getComputedStyle(document.querySelector('${switcher} summary .project-chip')).backgroundColor })`,
    );
    assert.match(top.first, /^project-mark switcher machine-pulse/);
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
      listed.map((r) => [r.name, r.href, r.mark, r.pictures]),
      [
        ["Meadow", "/p/meadow/review", "M", 1],
        ["Harbor", "/p/harbor/review", "H", 0],
        ["New project", "/welcome", "+", 0],
      ],
      "each project with its mark and its pictures, as the mock-up shows",
    );
    const hues = await browser.evaluate<number[]>(
      `[...document.querySelectorAll('${switcher} .switcher-list a[href^="/p/"] .project-mark')].map((c) => Number(c.style.getPropertyValue('--chip-hue')))`,
    );
    const apart = Math.abs((hues[0] ?? 0) - (hues[1] ?? 0)) % 360;
    assert.ok(Math.min(apart, 360 - apart) >= 30, `each project has its own colour: ${hues.join(", ")}`);
    assert.equal(
      await browser.evaluate<boolean>(`document.activeElement === document.querySelector('${switcher} summary')`),
      true,
      "focus stays on the switcher once its counts arrive",
    );
    assert.equal(listed[0]?.counts, "4 waiting");
    assert.equal(listed[1]?.counts, "nothing waits");
    await browser.key("Escape");
    await browser.until(`!document.querySelector('${switcher}').open`, "Escape closes the switcher");
  });

  test("switching keeps the kind of page, and the tab names the project", async () => {
    await browser.open(`${dashboard.base}/p/meadow/review`, "document.querySelector('.rv')");
    assert.match(await browser.evaluate<string>("document.title"), /^\(4 waiting for you\) Review · Meadow · /);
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
      "Harbor's own Review count, none at zero, not Meadow's 4",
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
    await browser.until(
      `document.querySelector('${switcher} a[href^="/p/harbor/"]')?.getAttribute('href') === "/p/harbor/settings/rental"`,
      "switching keeps the section",
    );
    const groups = await browser.evaluate<[string, string[]][]>(
      `[...document.querySelectorAll('.settings-nav [data-scope]')].map((g) => [g.querySelector('h2').textContent, [...g.querySelectorAll('a')].map((a) => a.textContent)])`,
    );
    assert.equal(groups[0]?.[0], "This project · Meadow");
    assert.deepEqual(groups[0]?.[1], ["Pipeline", "Style"]);
    assert.equal(groups[1]?.[0], "All projects");
    assert.deepEqual(groups[1]?.[1], ["GPU rental", "Projects and storage", "Access and limits"]);
  });

  const places = async () => {
    await browser.open(`${dashboard.base}/p/meadow/pipeline`, "document.querySelector('#side .side-nav a')");
    return browser.evaluate<string[]>(
      `[...document.querySelectorAll('#side .side-nav a')].map((a) => a.getAttribute('href'))`,
    );
  };

  test("one count of what waits: the switcher, the Review badge, the next decision and the tab title agree", async () => {
    await browser.viewport(DESKTOP);
    const start = (await (await fetch(`${dashboard.base}/p/meadow/api/start`)).json()) as {
      projects: { id: string; states: Record<string, number> }[];
    };
    assert.equal(start.projects[0]?.states["waiting-for-you"], 3, "the asset states count 3, the Review queue holds 4");
    await browser.open(`${dashboard.base}/p/meadow/pipeline`, "document.querySelector('#side .side-nav a')");
    await browser.evaluate("localStorage.clear()");
    await browser.open(`${dashboard.base}/p/meadow/pipeline`, "document.querySelector('#side .side-nav a')");
    await browser.until("document.querySelector('.next-decision .btn')", "the next decision", 20000);
    const shown = await browser.evaluate<{ badge: string; next: string; title: string }>(
      `({ badge: document.querySelector('#side .side-nav a[href$="/review"] .count')?.textContent ?? "", next: document.querySelector('.next-decision .btn').textContent.trim(), title: document.title })`,
    );
    assert.equal(shown.badge, "4");
    assert.equal(shown.next, "Review 4");
    assert.match(shown.title, /^\(4 waiting for you\) /);
    await browser.evaluate(`document.querySelector('${switcher} summary').click()`);
    await browser.until(
      `document.querySelector('${switcher} a[aria-current] .switcher-counts')?.textContent !== "…"`,
      "counts",
    );
    assert.equal(
      await browser.evaluate<string>(
        `document.querySelector('${switcher} a[aria-current] .switcher-counts').textContent`,
      ),
      `${shown.badge} waiting`,
    );
    await browser.open(`${dashboard.base}/p/harbor/review`, `document.querySelector('${switcher} summary')`);
    await browser.evaluate(`document.querySelector('${switcher} summary').click()`);
    await browser.until(
      `document.querySelector('${switcher} a[href^="/p/meadow/"] .switcher-counts')?.textContent !== "…"`,
      "Meadow's count from another project",
    );
    assert.equal(
      await browser.evaluate<string>(
        `document.querySelector('${switcher} a[href^="/p/meadow/"] .switcher-counts').textContent`,
      ),
      "4 waiting",
      "the server's count for another project is the Review queue's",
    );
  });

  test("switching keeps the place on every page", async () => {
    await browser.viewport(DESKTOP);
    for (const href of await places()) {
      await browser.open(`${dashboard.base}${href}`, `document.querySelector('${switcher} a[href^="/p/harbor/"]')`);
      const { here, target } = await browser.evaluate<{ here: string; target: string }>(
        `({ here: location.pathname, target: new URL(document.querySelector('${switcher} a[href^="/p/harbor/"]').href).pathname })`,
      );
      assert.equal(target, here.replace("/p/meadow/", "/p/harbor/"));
    }
  });

  for (const size of [DESKTOP, PHONE])
    test(`at ${size.name} the top bar names the project on every page and holds no coral control`, async () => {
      await browser.viewport(size);
      for (const href of await places()) {
        await browser.open(`${dashboard.base}${href}`, `document.querySelector('${switcher} summary b')`);
        const look = `(() => {
          const inView = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight; };
          const name = document.querySelector('${switcher} summary b');
          const mark = [...document.querySelectorAll('.project-mark')].find(inView);
          return { name: name.textContent, whole: name.scrollWidth <= name.clientWidth, inView: inView(name), mark: mark?.textContent ?? "" };
        })()`;
        assert.deepEqual(await browser.evaluate(look), { name: "Meadow", whole: true, inView: true, mark: "M" }, href);
        await browser.evaluate("scrollTo(0, document.documentElement.scrollHeight)");
        const scrolled = await browser.evaluate<{ inView: boolean; mark: string }>(look);
        assert.equal(scrolled.mark, "M", `the mark stays in view on ${href}`);
        if (size === PHONE) assert.ok(scrolled.inView, `the name stays in view at 360 on ${href}`);
        assert.deepEqual(await browser.evaluate<string[]>(CORAL_IN("#bar")), [], `no coral in the top bar of ${href}`);
      }
    });
});
