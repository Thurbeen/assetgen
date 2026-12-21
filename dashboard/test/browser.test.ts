import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { Browser, cornersShown, findChromium, markedPng, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const READY: Record<string, string> = {
  "/start": "document.querySelector('.home-block') && document.querySelector('.start-project')",
  "/overview": "document.querySelector('.swatch') && document.querySelector('.device-row')",
  "/monitor": "document.querySelector('.chart')",
  "/monitor/qa": "document.querySelector('.finding')",
  "/review": "document.querySelector('.stage img')",
  "/review/waiting": "document.querySelector('.tile')",
  "/review/approved": "document.querySelector('.tile')",
  "/review/all": "document.querySelector('.asset-card')",
  "/gallery": "document.querySelector('.gallery-tile img')",
  "/runs": "document.querySelector('.empty')",
  "/workflow": "document.querySelector('.workflow-simple')",
  "/fleet": "document.querySelector('.task')",
  "/settings": "document.querySelector('.roots-project')",
  "/settings/pipeline": "document.querySelector('.pl-row')",
};
const ROUTES = Object.keys(READY);
const NAV_ROUTES = ROUTES.filter((path) => !path.startsWith("/settings"));
const ASSET_READY = "document.querySelector('.stage img')";
const ONE_ASSET = "/review/all?asset=cracked_vase";
const GALLERY_READY = "document.querySelector('.gallery-views img') && document.querySelector('.timeline li')";
const GALLERY_ASSET = "/gallery?asset=round_table";
const PAGES = [...ROUTES, ONE_ASSET, GALLERY_ASSET];
const DRAWN_ASSETS = [
  "a_prop_with_a_very_long_identifier_that_must_wrap",
  "armchair",
  "cracked_vase",
  "floor_lamp",
  "paper_lantern",
  "round_table",
  "rusted_gate",
];
const SIDEBAR_ENTRIES = ["Start", "Board", "Assets", "History", "More", "machine", "Settings"];
const SIDEBAR_ROUTES: Record<string, string> = {
  Start: "/start",
  Board: "/workflow",
  Assets: "/gallery",
  History: "/runs",
  Settings: "/settings",
};
const REVIEW_ROUTES = ["/review", "/review/waiting", "/review/approved", "/review/all"];
const SIDE_VIEWS = ["back", "left", "right"];
const MIN_TOUCH_TARGET = 44;
const MIN_TEXT_CONTRAST = 4.5;
const PHONE_KEYBOARD_SHARE = 0.45;

const IMAGE_SHAPES = [markedPng(1200, 1200), markedPng(1600, 800), markedPng(800, 1600)];
const SMALLER_THAN_ANY_VIEWER = markedPng(240, 160);

const writeJson = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

function buildFixture(root: string): string {
  const store = join(root, "store");
  const kinds: Record<string, string> = { cracked_vase: "weapon" };
  const notThroughQa = "rusted_gate";
  const assets = [
    "round_table",
    "armchair",
    "floor_lamp",
    "paper_lantern",
    "a_prop_with_a_very_long_identifier_that_must_wrap",
    "cracked_vase",
    notThroughQa,
  ];
  const reviewed: { asset: string; view: string; round: string }[] = [];
  for (const [n, asset] of assets.entries()) {
    const image = asset === "cracked_vase" ? SMALLER_THAN_ANY_VIEWER : IMAGE_SHAPES[n % IMAGE_SHAPES.length];
    const files: Record<string, string> = { "concept/m1/concept.png": `sha-${asset}-front` };
    for (const view of SIDE_VIEWS) files[`views/m1/concept_${view}.png`] = `sha-${asset}-${view}`;
    for (const file of Object.keys(files)) {
      mkdirSync(join(store, asset, dirname(file)), { recursive: true });
      writeFileSync(join(store, asset, file), image);
    }
    const earlier =
      asset === "round_table"
        ? { m0: { stages: { concept: { files: { "concept/m0/concept.png": "sha-first-try" } } } } }
        : {};
    if (asset === "round_table") {
      mkdirSync(join(store, asset, "concept", "m0"), { recursive: true });
      writeFileSync(join(store, asset, "concept", "m0", "concept.png"), image);
    }
    writeJson(join(store, asset, "manifest.json"), { rounds: { ...earlier, m1: { stages: { concept: { files } } } } });
    if (asset !== notThroughQa)
      for (const view of ["front", ...SIDE_VIEWS]) reviewed.push({ asset, view, round: "m1" });
  }
  writeJson(join(store, "_pipeline", "coverage.json"), {
    total: 9,
    covered: 5,
    partial: 1,
    missing: 3,
    rows: [
      ...assets.map((id) => ({
        id,
        kind: kinds[id] ?? "prop",
        status: "covered",
        round: "m1",
        present: ["front", ...SIDE_VIEWS],
      })),
      { id: "robot", kind: "folk", status: "partial" },
      { id: "axe", kind: "weapon", status: "missing" },
      { id: "banner", kind: "icon-status-effect-with-a-long-name", status: "missing" },
      { id: "tile", kind: "floorpiece", status: "missing" },
    ],
  });
  for (const round of ["m1", "m2", "m3-a-manifest-with-a-rather-long-name"]) {
    writeJson(join(store, "_pipeline", "manifests", `${round}.json`), {
      round,
      assets: [{ id: "robot", views: ["left", "right"] }],
    });
  }
  mkdirSync(join(store, "_pipeline", "logs"));
  writeFileSync(join(store, "_pipeline", "logs", "m1.done"), "");
  writeFileSync(join(store, "_pipeline", "queue.txt"), "m1 m2 m3-a-manifest-with-a-rather-long-name\n");
  writeJson(join(store, "_pipeline", "approvals.json"), {
    version: 1,
    entries: [
      {
        asset: "floor_lamp",
        round: "m1",
        views: ["front", ...SIDE_VIEWS],
        decision: "approved",
        comment: "",
        view_comments: {},
        at: "2026-01-01T10:00:00Z",
      },
      {
        asset: "paper_lantern",
        round: "m1",
        views: ["front", ...SIDE_VIEWS],
        decision: "comment",
        comment: "the shade should be wider",
        view_comments: { back: "the handle is missing" },
        at: "2026-01-01T11:00:00Z",
      },
    ],
  });
  const qa = join(root, "qa");
  writeJson(join(qa, "sheets", "index-p1.json"), reviewed);
  writeJson(join(qa, "findings.json"), [
    ...["major", "medium", "minor", "minor"].map((severity, n) => ({
      id: `finding-${n}-with-a-long-identifier`,
      asset: "robot",
      kind: "folk",
      view: "left",
      round: "m1",
      severity,
      status: n === 3 ? "closed" : "requested",
      pass: n,
      what: "the left hand has six fingers and the silhouette drifts away from the approved front view",
      fix: "redraw the hand with five fingers",
      file: "round_table/concept/m1/concept.png",
    })),
    {
      id: "finding-vase",
      asset: "cracked_vase",
      kind: "weapon",
      view: "back",
      round: "m1",
      severity: "major",
      status: "requested",
      pass: 4,
      what: "the crack does not continue on the back",
      fix: "carry the crack around",
    },
  ]);
  const config = join(root, "dashboard.json");
  writeJson(config, {
    store,
    title: "Fixture Store",
    kinds: { folk: "character", floorpiece: "tile" },
    progress: {
      coverage: "_pipeline/coverage.json",
      manifests: "_pipeline/manifests",
      done: "_pipeline/logs",
      running: "never-matches-a-process",
      driver: "never-running-driver.sh",
      driver_env: "MANIFESTS",
      queue_file: "_pipeline/queue.txt",
    },
    qa: { findings: join(qa, "findings.json"), reviewed: join(qa, "sheets", "index-*.json") },
    review: { decisions: "_pipeline/approvals.json", notify: [] },
    palette: {
      colours: [
        { role: "base", name: "ink black", hex: "#0d0b10" },
        { role: "regular", name: "brick red with a long name", hex: "#6b1418" },
        { role: "metals", name: "worn bronze", hex: "#7a5a34" },
      ],
      accents: [
        { name: "signal orange", hex: "#ff5a1f" },
        { name: "lilac violet", hex: "#a64dff" },
      ],
      assign: "crc32",
      proposals: "_pipeline/palette-proposals.json",
      notify: [],
    },
    device: { sample_seconds: 1, nvidia_smi: ["nvidia-smi-is-not-installed-here"] },
    fleet: { command: [buildFleet(root)], labels: { step: "example/step" } },
  });
  return config;
}

const LONG_QUESTION =
  "1. Pick the redraw scope for every asset that failed the palette check in the last round: A redraw all of them now, B redraw only the ones with a major finding, C wait for the next style adapter round. Recommend B: it keeps the rented batch small, see https://example.test/a/very/long/link/to/the/batch/plan/that/has/no/place/to/break.";

function buildFleet(root: string): string {
  const tasks = join(root, "tasks.json");
  writeJson(tasks, [
    {
      metadata: {
        name: "a-task-with-two-long-questions",
        labels: {
          "assetsmith.dev/project": "default",
          "example/step": "an-unusually-long-step-name-that-cannot-break-anywhere-on-a-narrow-phone-screen",
        },
      },
      status: {
        phase: "Running",
        declared: [
          { kind: "Question", id: "gate-scope-g1", text: LONG_QUESTION },
          { kind: "Question", id: "gate-palette-g1", text: LONG_QUESTION },
        ],
      },
    },
  ]);
  const fleet = join(root, "fleet");
  writeFileSync(fleet, `#!/bin/sh\ncase "$1 $2" in 'list task') cat '${tasks}';; *) echo '[]';; esac\n`);
  chmodSync(fleet, 0o755);
  return fleet;
}

const chromium = findChromium();
const touchViewports = VIEWPORTS.filter((v) => v.touch);
const phones = VIEWPORTS.filter((v) => v.touch && v.width < v.height);
const landscapes = VIEWPORTS.filter((v) => v.touch && v.width > v.height);
const wide = VIEWPORTS.filter((v) => v.width > 760 && v.height > 500);
const narrow = VIEWPORTS.filter((v) => !wide.includes(v));
const desktop = VIEWPORTS[0];

const VISIBLE = `(e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 1 && r.height > 1 && s.visibility !== "hidden" && s.display !== "none" && !e.closest("[hidden]") && !e.closest(".sr-only"); }`;
const SIDEBAR = `(() => {
  const visible = ${VISIBLE};
  const side = document.querySelector("#side");
  const entries = [...side.querySelectorAll("[data-entry]")];
  return {
    shown: side !== null && visible(side) && side.getBoundingClientRect().left === 0,
    top: [...side.querySelector(".side-head").children].map((e) => e.matches(".brand") ? "brand " + e.querySelector("img.sigil").getAttribute("src") : e.matches(".project, .project-name") ? "project" : e.tagName),
    entries: entries.filter(visible).map((e) => e.dataset.entry),
    inView: entries.filter(visible).every((e) => { const r = e.getBoundingClientRect(); const scrolls = side.scrollHeight > side.clientHeight; return r.left >= 0 && r.right <= innerWidth + 1 && (scrolls || (r.top >= 0 && r.bottom <= innerHeight + 1)); }),
    current: entries.filter((e) => e.matches("[aria-current]")).map((e) => e.dataset.entry),
    hrefs: Object.fromEntries(entries.filter((e) => e.matches("a")).map((e) => [e.dataset.entry, e.getAttribute("href").replace(/^\\/p\\/default/, "")])),
  };
})()`;
type Sidebar = {
  shown: boolean;
  top: string[];
  entries: string[];
  inView: boolean;
  current: string[];
  hrefs: Record<string, string>;
};
const NAME = `(e) => (e.getAttribute("aria-label") || e.textContent || e.id || e.className).trim().replace(/\\s+/g, " ").slice(0, 40)`;

describe("assetsmith dashboard in a browser", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let root: string;
  let base: string;
  let server: ChildProcess;
  let browser: Browser;

  const at = async (viewport: Viewport, path: string) => {
    await browser.viewport(viewport);
    await browser.evaluate("(() => { try { localStorage.clear(); } catch {} })()");
    await browser.open(base + path, READY[path] ?? (path.startsWith("/gallery") ? GALLERY_READY : ASSET_READY));
  };

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "assetsmith-dashboard-browser-"));
    const config = buildFixture(root);
    ({ server, base } = await startDashboard(["--config", config]));
    browser = await Browser.launch(chromium as string);
    await browser.open(`${base}/overview`, READY["/overview"]);
  });

  after(async () => {
    await browser?.close();
    server?.kill();
    rmSync(root, { recursive: true, force: true });
  });

  test("no page scrolls sideways at any size", async () => {
    for (const viewport of VIEWPORTS) {
      for (const route of PAGES) {
        await at(viewport, route);
        const overflow = await browser.evaluate<string[]>(`(() => {
          const visible = ${VISIBLE};
          const wide = document.documentElement.scrollWidth > innerWidth ? ["the page itself: " + document.documentElement.scrollWidth] : [];
          const inScroller = (e) => { for (let p = e.parentElement; p; p = p.parentElement) if (/auto|scroll/.test(getComputedStyle(p).overflowX)) return true; return false; };
          return wide.concat([...document.querySelectorAll("#app *")].filter(visible).filter((e) => !inScroller(e)).filter((e) => { const r = e.getBoundingClientRect(); return r.right > innerWidth + 1 || r.left < -1; }).slice(0, 5).map((e) => e.tagName + "." + e.className));
        })()`);
        assert.deepEqual(overflow, [], `${viewport.name} ${route}`);
      }
    }
  });

  test("every touch target is at least 44 px on touch screens", async () => {
    for (const viewport of touchViewports) {
      for (const route of PAGES) {
        await at(viewport, route);
        const small = await browser.evaluate<string[]>(`(() => {
          const visible = ${VISIBLE}; const name = ${NAME};
          return [...document.querySelectorAll("a, button, select, summary, textarea, input")].filter(visible).filter((e) => !e.closest("main p, main li, main dd") || e.matches("button, input, select"))
            .map((e) => { const r = e.getBoundingClientRect(); return { n: name(e), w: Math.round(r.width), h: Math.round(r.height) }; })
            .filter((x) => x.w < ${MIN_TOUCH_TARGET} || x.h < ${MIN_TOUCH_TARGET}).map((x) => x.n + " " + x.w + "x" + x.h);
        })()`);
        assert.deepEqual(small, [], `${viewport.name} ${route}`);
      }
    }
  });

  test("at desktop size every page shows the sidebar with every entry and marks the current one", async () => {
    for (const viewport of wide) {
      for (const route of [...NAV_ROUTES, "/settings"]) {
        await at(viewport, route);
        const side = await browser.evaluate<Sidebar>(SIDEBAR);
        assert.ok(side.shown, `${viewport.name} ${route}: the sidebar shows at the left edge`);
        assert.deepEqual(side.top, ["brand /icon-small.svg", "project"], `${viewport.name} ${route}: its top`);
        assert.deepEqual(side.entries, SIDEBAR_ENTRIES, `${viewport.name} ${route}: its entries`);
        assert.ok(side.inView, `${viewport.name} ${route}: every entry sits in the viewport`);
        const own = Object.entries(SIDEBAR_ROUTES).find(([, path]) => path === route)?.[0];
        assert.deepEqual(side.current, [own ?? "More"], `${viewport.name} ${route}: the current page is marked`);
        assert.deepEqual(side.hrefs, SIDEBAR_ROUTES, `${viewport.name} ${route}: where the entries lead`);
      }
    }
  });

  test("on a narrow screen one tap on the menu button shows every sidebar entry", async () => {
    for (const viewport of narrow) {
      for (const route of ["/start", "/monitor/qa"]) {
        await at(viewport, route);
        const closed = await browser.evaluate<Sidebar>(SIDEBAR);
        assert.deepEqual(closed.entries, [], `${viewport.name} ${route}: the sidebar starts closed`);
        const buttons = await browser.evaluate<number>(
          `[...document.querySelectorAll('[data-action="menu"]')].filter(${VISIBLE}).length`,
        );
        assert.equal(buttons, 1, `${viewport.name} ${route}: one menu button`);
        await browser.evaluate(`[...document.querySelectorAll('[data-action="menu"]')].find(${VISIBLE}).click()`);
        const open = await browser.evaluate<Sidebar>(SIDEBAR);
        assert.deepEqual(open.entries, SIDEBAR_ENTRIES, `${viewport.name} ${route}: one tap shows every entry`);
        assert.ok(open.inView, `${viewport.name} ${route}: every entry sits in the viewport`);
        assert.deepEqual(open.top, ["brand /icon-small.svg", "project"], `${viewport.name} ${route}: its top`);
        await browser.evaluate(`document.querySelector('#side [data-entry="History"]').click()`);
        await browser.until("location.pathname === '/p/default/runs'", "the history page");
        const after = await browser.evaluate<Sidebar>(SIDEBAR);
        assert.deepEqual(after.entries, [], `${viewport.name}: following an entry closes the sidebar`);
      }
    }
  });

  test("the open sidebar takes focus, and Escape or a tap outside closes it without acting on the page", async () => {
    const viewport = phones[0];
    const menu = `[...document.querySelectorAll('[data-action="menu"]')].find(${VISIBLE})`;
    const expanded = () => browser.evaluate<string>(`${menu}.getAttribute("aria-expanded")`);
    const openIt = async () => {
      await browser.tap('[data-action="menu"]');
      await browser.until(`${SIDEBAR}.entries.length > 0`, "the sidebar to open");
      assert.equal(await expanded(), "true", "the menu button says the sidebar is open");
      assert.ok(await browser.evaluate<boolean>("document.querySelector('#side').contains(document.activeElement)"));
    };
    await at(viewport, "/start");
    await openIt();
    await browser.key("Escape");
    assert.deepEqual((await browser.evaluate<Sidebar>(SIDEBAR)).entries, [], "Escape closes it");
    assert.equal(await expanded(), "false");
    assert.ok(await browser.evaluate<boolean>(`document.activeElement === ${menu}`), "focus goes back to the menu");
    await openIt();
    const point = await browser.evaluate<{ x: number; y: number }>(
      `(() => { const target = document.querySelector(".start-project a.btn[data-nav]"); target.scrollIntoView({ block: "center" }); const r = target.getBoundingClientRect(); return { x: innerWidth - 12, y: r.top + r.height / 2 }; })()`,
    );
    await browser.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
    await browser.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await browser.until(`${SIDEBAR}.entries.length === 0`, "a tap outside to close the sidebar");
    await browser.evaluate("new Promise((done) => setTimeout(done, 300))");
    assert.equal(
      await browser.evaluate<string>("location.pathname"),
      "/p/default/start",
      "the tap acts on nothing else",
    );
    assert.equal(await expanded(), "false");
  });

  test("no review shortcut acts on the page behind the open sidebar", async () => {
    for (const viewport of [phones[0], landscapes[0]]) {
      await at(viewport, "/review");
      const page = "document.querySelector('#main').textContent";
      const settled = async () => {
        let last = "";
        for (;;) {
          const now = await browser.evaluate<string>(page);
          if (now === last) return now;
          last = now;
          await browser.evaluate("new Promise((done) => setTimeout(done, 300))");
        }
      };
      const before = await settled();
      await browser.tap('[data-action="menu"]');
      await browser.until(`${SIDEBAR}.entries.length > 0`, "the sidebar to open");
      for (const key of ["j", "ArrowRight", "2"]) await browser.key(key);
      await browser.evaluate("new Promise((done) => setTimeout(done, 300))");
      assert.equal(await browser.evaluate<string>(page), before, `${viewport.name}: a key acted behind the sidebar`);
    }
  });

  test("there is one navigation: no top-bar links and no bottom tabs at any size", async () => {
    for (const viewport of VIEWPORTS) {
      await at(viewport, "/monitor");
      if (narrow.includes(viewport))
        await browser.evaluate(`[...document.querySelectorAll('[data-action="menu"]')].find(${VISIBLE}).click()`);
      const outside = await browser.evaluate<string[]>(`(() => {
        const visible = ${VISIBLE};
        return [...document.querySelectorAll("nav, #tabs, .primary-nav")].filter(visible).filter((e) => !e.closest("#side, #main")).map((e) => e.id || e.className)
          .concat([...document.querySelectorAll("a[data-nav]")].filter(visible).filter((a) => !a.closest("#side, #main, dialog, .waiting-pill") && !a.matches(".waiting-pill")).map((a) => a.getAttribute("href")));
      })()`);
      assert.deepEqual(outside, [], `${viewport.name}: navigation outside the sidebar`);
      assert.equal(
        await browser.evaluate<number>(`document.querySelectorAll('nav[aria-label="Sections"]').length`),
        1,
        viewport.name,
      );
    }
  });

  test("More lists every page and marks the current one", async () => {
    for (const viewport of [desktop, phones[0]]) {
      for (const route of NAV_ROUTES) {
        await at(viewport, route);
        const more = await browser.evaluate<{ all: string[]; current: string[] }>(`(() => {
          const links = [...document.querySelectorAll("#more a[data-nav]")];
          const section = (a) => a.getAttribute("href").replace(/^\\/p\\/default/, "");
          return { all: [...new Set(links.map(section))].sort(), current: links.filter((a) => a.getAttribute("aria-current") === "page").map(section) };
        })()`);
        assert.deepEqual(more.all, [...NAV_ROUTES, "/settings"].sort(), `${viewport.name} ${route}`);
        assert.deepEqual(more.current, [route], `${viewport.name} ${route}`);
      }
      if (narrow.includes(viewport))
        await browser.evaluate(`[...document.querySelectorAll('[data-action="menu"]')].find(${VISIBLE}).click()`);
      await browser.evaluate(`[...document.querySelectorAll('[data-action="open-more"]')].find(${VISIBLE}).click()`);
      assert.ok(
        await browser.evaluate<boolean>("document.querySelector('#more').open"),
        `${viewport.name}: More opens`,
      );
    }
  });

  test("Settings is one full-size link in the sidebar, marked on its own page", async () => {
    for (const viewport of VIEWPORTS) {
      for (const route of ["/overview", "/settings"]) {
        await at(viewport, route);
        if (narrow.includes(viewport))
          await browser.evaluate(`[...document.querySelectorAll('[data-action="menu"]')].find(${VISIBLE}).click()`);
        const links = await browser.evaluate<{ size: number[]; reachable: boolean; current: boolean }[]>(`(() => {
          const visible = ${VISIBLE};
          return [...document.querySelectorAll("a.settings-link")].filter(visible).map((a) => {
            const r = a.getBoundingClientRect();
            const side = a.closest(".side");
            const scrolls = side !== null && side.scrollHeight > side.clientHeight;
            return { size: [r.width, r.height], reachable: r.left >= 0 && r.right <= innerWidth + 1 && (scrolls || (r.top >= 0 && r.bottom <= innerHeight + 1)), current: a.getAttribute("aria-current") === "page" };
          });
        })()`);
        assert.equal(links.length, 1, `${viewport.name} ${route}: one Settings link shows`);
        assert.ok(
          links[0].size.every((side) => side >= MIN_TOUCH_TARGET),
          `${viewport.name} ${route}: ${links[0].size}`,
        );
        assert.ok(links[0].reachable, `${viewport.name} ${route}: the Settings link cannot be reached`);
        assert.equal(links[0].current, route === "/settings", `${viewport.name} ${route}: current mark`);
      }
    }
  });

  test("keyboard focus, a typed value and scroll positions survive a repaint", async () => {
    await at(desktop, "/overview");
    await browser.evaluate(
      "(() => { const row = document.querySelector('a.device-row'); row.focus(); scrollTo(0, 240); window.focusedBefore = row; })()",
    );
    await browser.until("!window.focusedBefore.isConnected", "a live update to repaint the overview", 20000);
    assert.deepEqual(await browser.evaluate("[document.activeElement.className, scrollY]"), ["card device-row", 240]);

    await at(phones[0], "/monitor/qa");
    await browser.evaluate(
      "(() => { const row = document.querySelectorAll('.filter-row')[1]; row.scrollLeft = 120; })()",
    );
    await browser.evaluate("document.querySelector('[data-filter=redrawn]').click()");
    assert.equal(await browser.evaluate("document.querySelectorAll('.filter-row')[1].scrollLeft"), 120);
    await browser.evaluate("document.querySelector('[data-filter=redrawn]').click()");

    await at(desktop, "/monitor/qa");
    await browser.evaluate(
      "(() => { const s = document.querySelector('details.prompt summary, .finding .thumb'); s.focus(); })()",
    );
    await browser.evaluate(
      "document.querySelector('[data-filter=severity]').dispatchEvent(new MouseEvent('click', { bubbles: true }))",
    );
    assert.equal(await browser.evaluate("document.querySelector('#finding-search').value"), "");
    assert.notEqual(await browser.evaluate("document.activeElement.id"), "finding-search");
  });

  test("the keyboard reaches the content first through a skip link, and a page change moves focus to its heading", async () => {
    await at(desktop, "/overview");
    await browser.key("Tab");
    assert.equal(await browser.evaluate("document.activeElement.getAttribute('href')"), "#main");
    await browser.evaluate("document.querySelector('#side a[href=\"/p/default/runs\"]').click()");
    await browser.until("location.pathname === '/p/default/runs'", "the history page");
    assert.equal(
      await browser.evaluate(
        "document.activeElement.tagName + ':' + document.activeElement.getAttribute('aria-label')",
      ),
      "MAIN:History",
    );
    await browser.evaluate("new Promise((done) => setTimeout(done, 300))");
    assert.equal(await browser.evaluate("document.activeElement.tagName"), "MAIN");
    for (const route of ROUTES) {
      await at(desktop, route);
      assert.equal(await browser.evaluate("document.querySelectorAll('h1').length"), 1, route);
    }
  });

  test("an open sheet takes the review keys from the page behind it, and its button marks the page it holds", async () => {
    const page = `JSON.stringify({ path: location.pathname + location.search, view: document.querySelector('.view[aria-pressed=true]')?.dataset.view, toasts: document.querySelector('#toasts').children.length })`;
    for (const viewport of [desktop, ...touchViewports]) {
      await at(viewport, "/review");
      const before = await browser.evaluate<string>(page);
      const more = `[...document.querySelectorAll('[data-action="open-more"]')].find((b) => b.getClientRects().length)`;
      await browser.evaluate(`${more}.click()`);
      assert.ok(await browser.evaluate<boolean>("document.querySelector('#more').open"), viewport.name);
      assert.equal(await browser.evaluate(`${more}.getAttribute("aria-current")`), "true", viewport.name);
      for (const key of ["a", "j", "2"]) {
        await browser.evaluate(
          `document.dispatchEvent(new KeyboardEvent("keydown", { key: "${key}", bubbles: true }))`,
        );
      }
      await browser.evaluate("new Promise((done) => setTimeout(done, 300))");
      assert.equal(
        await browser.evaluate<string>(page),
        before,
        `${viewport.name}: no key acts on the page behind the sheet`,
      );
      await browser.evaluate("document.querySelector('#more').close()");
    }
  });

  test("on a phone the image, the view strip and Approve fit one screen, in portrait and in landscape", async () => {
    for (const viewport of touchViewports) {
      await at(viewport, "/review");
      const fit = await browser.evaluate<Record<string, boolean>>(`(() => {
        const inView = (selector) => { const r = document.querySelector(selector).getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight + 1 && r.left >= 0 && r.right <= innerWidth + 1; };
        return { image: inView(".stage"), approve: inView("[data-action=approve]"), comment: inView("[data-action=focus-comment], #comment-text") };
      })()`);
      assert.deepEqual(fit, { image: true, approve: true, comment: true }, viewport.name);
    }
  });

  test("a sideways swipe changes the view, a vertical drag does not, and the next asset is a tap away", async () => {
    const [phone] = phones;
    await at(phone, "/review");
    const view = "document.querySelector('.view[aria-pressed=true]').dataset.view";
    const stage = await browser.evaluate<{ x: number; y: number }>(
      "(() => { const r = document.querySelector('.stage').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()",
    );
    assert.equal(await browser.evaluate(view), "front");
    await browser.drag({ x: stage.x + 100, y: stage.y }, { x: stage.x - 100, y: stage.y });
    assert.equal(await browser.evaluate(view), "back");
    await browser.drag({ x: stage.x + 40, y: stage.y + 100 }, { x: stage.x - 30, y: stage.y - 100 });
    assert.equal(await browser.evaluate(view), "back");
    const asset = "document.querySelector('.panel h2').textContent.trim()";
    const first = await browser.evaluate<string>(asset);
    await browser.evaluate("document.querySelector('[data-action=next-asset]').click()");
    assert.notEqual(await browser.evaluate(asset), first);
    await browser.evaluate("document.querySelector('[data-action=prev-asset]').click()");
    assert.equal(await browser.evaluate(asset), first);
  });

  test("a decision leaves the keyboard on the page, not on the next asset's Approve button", async () => {
    await at(desktop, "/review");
    await browser.evaluate(
      "(() => { const b = document.querySelector('[data-action=approve]'); b.focus(); b.click(); })()",
    );
    assert.equal(await browser.evaluate("document.activeElement.tagName"), "MAIN");
    await browser.key("u");
    await browser.until("document.querySelector('.stepper span').textContent.startsWith('1 of 3')", "the undo");
  });

  test("the comment box and the view tags stay above a phone keyboard", async () => {
    for (const viewport of phones) {
      await at(viewport, "/review");
      await browser.tap("[data-action=focus-comment]");
      await browser.until("document.activeElement.id === 'comment-text'", "the comment box to take focus");
      await browser.type("too dark @");
      await browser.until("!document.querySelector('#tag-menu').hidden", "the view tag menu");
      await new Promise((r) => setTimeout(r, 400));
      const box = await browser.evaluate<{
        fontSize: number;
        menuBottom: number;
        fieldTop: number;
        options: number;
        named: boolean;
      }>(`(() => {
        const field = document.querySelector("#comment-text"); const menu = document.querySelector("#tag-menu");
        return { fontSize: parseFloat(getComputedStyle(field).fontSize), menuBottom: menu.getBoundingClientRect().bottom, fieldTop: field.getBoundingClientRect().top, options: menu.querySelectorAll("[data-tag]").length, named: Boolean(field.labels.length || field.getAttribute("aria-label")) };
      })()`);
      assert.ok(box.fontSize >= 16, `${viewport.name}: ${box.fontSize} px text makes a phone zoom in`);
      assert.equal(box.options, 4);
      assert.ok(box.named, "the comment box has no accessible name");
      assert.ok(
        box.fieldTop >= 0 && box.menuBottom <= viewport.height * (1 - PHONE_KEYBOARD_SHARE),
        `${viewport.name}: the menu ends at ${box.menuBottom}`,
      );
      await browser.tap("[data-tag=left]");
      assert.equal(await browser.evaluate("document.querySelector('#comment-text').value"), "too dark @left ");
      assert.equal(await browser.evaluate("document.activeElement.id"), "comment-text");
    }
  });

  test("the sidebar, and the bar on a phone, show the app icon", async () => {
    for (const viewport of [desktop, phones[0]]) {
      await at(viewport, "/start");
      const marks = await browser.evaluate<{ tag: string; path: string; drawn: boolean }[]>(
        `[...document.querySelectorAll('.sigil')].filter((m) => m.getClientRects().length).map((m) => ({
          tag: m.tagName,
          path: m.src ? new URL(m.src).pathname : '',
          drawn: m.complete && m.naturalWidth > 0,
        }))`,
      );
      assert.ok(marks.length > 0, `${viewport.name} shows no brand mark`);
      for (const mark of marks)
        assert.deepEqual(mark, { tag: "IMG", path: "/icon-small.svg", drawn: true }, viewport.name);
    }
  });

  test("the fullscreen viewer is a dialog that traps focus and gives it back", async () => {
    await at(desktop, "/review");
    await browser.evaluate("document.querySelector('.stage .zoom').focus()");
    await browser.key("Enter");
    await browser.until("!document.querySelector('#lightbox').hidden", "the viewer");
    assert.deepEqual(
      await browser.evaluate(
        "(() => { const box = document.querySelector('#lightbox'); return [box.getAttribute('role'), box.getAttribute('aria-modal'), box.contains(document.activeElement)]; })()",
      ),
      ["dialog", "true", true],
    );
    for (let i = 0; i < 12; i++) await browser.key("Tab");
    assert.equal(await browser.evaluate("document.querySelector('#lightbox').contains(document.activeElement)"), true);
    await browser.key("Escape");
    assert.equal(await browser.evaluate("document.querySelector('#lightbox').hidden"), true);
    assert.equal(await browser.evaluate("document.activeElement.classList.contains('zoom')"), true);
  });

  test("the fullscreen viewer keeps its image centred when the image or its own chip is clicked", async () => {
    const offCentre = `(() => {
      const frame = document.querySelector('#lightbox .frame');
      const outer = frame.getBoundingClientRect();
      const image = document.querySelector('#lightbox img').getBoundingClientRect();
      return Math.max(
        Math.abs(image.left + image.width / 2 - (outer.left + frame.clientLeft + frame.clientWidth / 2)),
        Math.abs(image.top + image.height / 2 - (outer.top + frame.clientTop + frame.clientHeight / 2)),
      );
    })()`;
    const moved: string[] = [];
    const opened = { larger: 0, smaller: 0 };
    for (const viewport of [desktop, phones[0], landscapes[0]]) {
      for (const page of [...REVIEW_ROUTES, "/gallery", ONE_ASSET, GALLERY_ASSET]) {
        await at(viewport, page);
        if (!(await browser.evaluate("!!document.querySelector('main [data-lightbox]')"))) continue;
        await press("main [data-lightbox]");
        await browser.until("document.querySelector('#lightbox img')?.complete", "the viewer");
        const smaller = await browser.evaluate<boolean>(
          "document.querySelector('#lightbox img').naturalWidth < document.querySelector('#lightbox .frame').clientWidth",
        );
        opened[smaller ? "smaller" : "larger"]++;
        const outside = await browser.evaluate<number>(`(() => {
          const frame = document.querySelector('#lightbox .frame');
          const outer = frame.getBoundingClientRect();
          const image = document.querySelector('#lightbox img').getBoundingClientRect();
          const left = outer.left + frame.clientLeft, top = outer.top + frame.clientTop;
          return Math.max(left - image.left, top - image.top, image.right - left - frame.clientWidth, image.bottom - top - frame.clientHeight);
        })()`);
        if (outside > 1) moved.push(`${viewport.name} ${page} opened: ${Math.round(outside)}px outside the frame`);
        for (const [click, selector] of [
          ["opened", ""],
          ["image clicked", "#lightbox .frame img"],
          ["chip clicked", "#lightbox footer .chip[aria-pressed=true]"],
          ["image clicked again", "#lightbox .frame img"],
        ]) {
          if (selector) {
            if (!(await browser.evaluate(`!!document.querySelector(${JSON.stringify(selector)})`))) continue;
            await press(selector);
          }
          await browser.until(`${offCentre} <= 2`, "the image to settle", 1000).catch(() => {});
          const off = await browser.evaluate<number>(offCentre);
          if (off > 2) moved.push(`${viewport.name} ${page} ${click}: ${Math.round(off)}px off centre`);
        }
        await browser.key("Escape");
      }
    }
    assert.ok(opened.smaller > 0 && opened.larger > 0, JSON.stringify(opened));
    assert.deepEqual(moved, []);
  });

  test("a zoomed image stays where it is, centred, when its provenance arrives after the zoom", async () => {
    await at(desktop, GALLERY_ASSET);
    await browser.evaluate(`(() => {
      const fetchNow = window.fetch;
      const held = [];
      window.releaseProvenance = () => held.splice(0).forEach((release) => release());
      window.fetch = (url, init) =>
        String(url).includes("/api/provenance")
          ? new Promise((release) => held.push(release)).then(() => fetchNow(url, init))
          : fetchNow(url, init);
    })()`);
    await press("main [data-lightbox]");
    await press("#lightbox footer .chip:not([aria-pressed=true])");
    await browser.until("document.querySelector('#lightbox img')?.complete", "the viewer");
    await press("#lightbox .frame img");
    await browser.until("document.querySelector('#lightbox .frame').scrollTop > 0", "the zoomed image to centre");
    const view =
      "(() => { const f = document.querySelector('#lightbox .frame'); return [f.scrollLeft, f.scrollTop, f.clientWidth, f.clientHeight]; })()";
    const centred = await browser.evaluate<number[]>(view);
    await browser.evaluate("window.releaseProvenance()");
    await browser.until("document.querySelector('#lightbox .provenance > :not(summary)')", "the provenance");
    assert.deepEqual(await browser.evaluate<number[]>(view), centred);
    await browser.key("Escape");
  });

  test("the chart is readable: it names its scale and reads out the hour under a finger", async () => {
    for (const viewport of [desktop, phones[0]]) {
      await at(viewport, "/monitor");
      assert.match(
        await browser.evaluate<string>("document.querySelector('.chart-scale').textContent"),
        /\d+ \/ h/,
        viewport.name,
      );
      assert.ok(
        (await browser.evaluate<number>("document.querySelector('.chart').getBoundingClientRect().height")) >= 150,
        viewport.name,
      );
      await browser.evaluate(
        "document.querySelector('.chart .hit:nth-of-type(3)').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))",
      );
      assert.match(
        await browser.evaluate<string>("document.querySelector('.chart-readout').textContent"),
        /h ago: \d+ images/,
        viewport.name,
      );
    }
  });

  test("filters say whether they are pressed, and small text keeps a 4.5 to 1 contrast", async () => {
    await at(desktop, "/monitor/qa");
    assert.deepEqual(
      await browser.evaluate(
        "[...document.querySelectorAll('[data-filter=status]')].map((c) => c.getAttribute('aria-pressed'))",
      ),
      ["true", "false", "false", "false"],
    );
    for (const route of ["/monitor", "/overview", "/review"]) {
      await at(desktop, route);
      const weak = await browser.evaluate<string[]>(`(() => {
        const channel = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
        const parse = (c) => (c.match(/[\\d.]+/g) || []).map(Number);
        const luminance = ([r, g, b]) => 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
        const backdrop = (e) => { for (let p = e; p; p = p.parentElement) { const c = parse(getComputedStyle(p).backgroundColor); if (c.length === 3 || c[3] > 0.9) return c; } return [13, 10, 12]; };
        const visible = ${VISIBLE};
        return [...document.querySelectorAll(".side *, main .label, main .mono, main .faint, main .muted, .queue li, .kinds th")].filter(visible).filter((e) => [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()))
          .map((e) => { const a = luminance(parse(getComputedStyle(e).color)); const b = luminance(backdrop(e)); return { e, ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) }; })
          .filter((x) => x.ratio < ${MIN_TEXT_CONTRAST}).map((x) => x.e.className + " " + x.ratio.toFixed(2)).slice(0, 5);
      })()`);
      assert.deepEqual(weak, [], route);
    }
  });

  test("motion stops for people who ask for less of it", async () => {
    await at(desktop, "/monitor");
    await browser.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    const moving = await browser.evaluate<string[]>(
      "[...document.querySelectorAll('#app *')].filter((e) => { const s = getComputedStyle(e); return (s.animationName !== 'none' && parseFloat(s.animationDuration) > 0.01) || parseFloat(s.transitionDuration) > 0.01; }).map((e) => e.className).slice(0, 5)",
    );
    await browser.send("Emulation.setEmulatedMedia", { features: [] });
    assert.deepEqual(moving, []);
  });

  const cards = "[...document.querySelectorAll('.asset-card')].map((c) => c.dataset.asset)";
  const shownAsset = "document.querySelector('.panel h2').textContent.trim()";
  const press = (selector: string) => browser.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);

  test("All lists every drawn asset whatever its state, and narrows by review status, QA status, kind and name", async () => {
    for (const viewport of [desktop, phones[0]]) {
      await at(viewport, "/review/all");
      assert.deepEqual(await browser.evaluate(cards), DRAWN_ASSETS, viewport.name);
      await press("[data-filter=status][data-value=approved]");
      assert.deepEqual(await browser.evaluate(cards), ["floor_lamp"], viewport.name);
      assert.deepEqual(
        await browser.evaluate(
          "[document.querySelector('[data-filter=status][data-value=approved]').getAttribute('aria-pressed'), location.search]",
        ),
        ["true", "?status=approved"],
      );
      await press("[data-filter=status][data-value=approved]");
      await press("[data-filter=status][data-value=not-ready]");
      assert.deepEqual(await browser.evaluate(cards), ["cracked_vase", "rusted_gate"], viewport.name);
      await press("[data-filter=qa][data-value=open]");
      assert.deepEqual(await browser.evaluate(cards), ["cracked_vase"], viewport.name);
      await press("[data-filter=qa][data-value=open]");
      await press("[data-filter=status][data-value=not-ready]");
      await browser.evaluate(
        "(() => { const kind = document.querySelector('#asset-kind'); kind.value = 'weapon'; kind.dispatchEvent(new Event('change', { bubbles: true })); })()",
      );
      assert.deepEqual(await browser.evaluate(cards), ["cracked_vase"], viewport.name);
      await browser.evaluate(
        "(() => { const kind = document.querySelector('#asset-kind'); kind.value = ''; kind.dispatchEvent(new Event('change', { bubbles: true })); })()",
      );
      await browser.evaluate("document.querySelector('#asset-search').focus()");
      await browser.type("lantern");
      assert.deepEqual(await browser.evaluate(cards), ["paper_lantern"], viewport.name);
      assert.equal(await browser.evaluate("document.activeElement.id"), "asset-search", "typing keeps the search box");
    }
  });

  test("any asset opens from All with its views, history and QA findings, and J and K walk the filtered list", async () => {
    await at(desktop, "/review/all");
    await press("[data-filter=status][data-value=to-review]");
    await press(".asset-card");
    await browser.until(ASSET_READY, "the asset to open");
    assert.equal(await browser.evaluate(shownAsset), DRAWN_ASSETS[0]);
    assert.match(await browser.evaluate<string>("document.querySelector('.stepper span').textContent"), /^1 of 3/);
    await browser.key("j");
    assert.deepEqual(await browser.evaluate(`[${shownAsset}, new URLSearchParams(location.search).get('asset')]`), [
      "armchair",
      "armchair",
    ]);
    await browser.key("j");
    await browser.key("j");
    assert.equal(await browser.evaluate(shownAsset), "round_table");
    await browser.key("k");
    assert.equal(await browser.evaluate(shownAsset), "armchair");
    await press(".crumb a");
    await browser.until(READY["/review/all"], "the list");
    assert.equal(
      await browser.evaluate(
        "document.querySelector('[data-filter=status][data-value=to-review]').getAttribute('aria-pressed')",
      ),
      "true",
      "the filters survive the visit",
    );

    await browser.open(`${base}/review/all?status=approved&asset=armchair`, ASSET_READY);
    assert.equal(await browser.evaluate(shownAsset), "armchair", "an asset outside the filters still opens as itself");
    await browser.open(`${base}/review/all?asset=no_such_asset`, "document.querySelector('main .empty')");
    assert.equal(
      await browser.evaluate("document.querySelector('[data-action=approve]')"),
      null,
      "an unknown asset never shows another one in its place",
    );

    for (const viewport of [desktop, phones[0]]) {
      await at(viewport, ONE_ASSET);
      assert.match(
        await browser.evaluate<string>("document.querySelector('.asset-findings').textContent"),
        /the crack does not continue on the back/,
        viewport.name,
      );
      assert.deepEqual(
        await browser.evaluate(
          "[document.querySelectorAll('.views .view').length, document.querySelector('[data-action=approve]').disabled]",
        ),
        [4, false],
        viewport.name,
      );
      await at(viewport, "/review/all?asset=paper_lantern");
      assert.match(
        await browser.evaluate<string>("document.querySelector('.history').textContent"),
        /the shade should be wider/,
        viewport.name,
      );
      await at(viewport, "/review/all?asset=floor_lamp");
      assert.equal(
        await browser.evaluate("document.querySelector('[data-action=approve]').disabled"),
        true,
        `${viewport.name}: an approved asset has nothing left to approve`,
      );
    }
  });

  test("the gallery shows every asset by kind with light thumbnails, and filters like All", async () => {
    const tiles = "[...document.querySelectorAll('.gallery-tile')].map((t) => t.dataset.asset)";
    for (const viewport of VIEWPORTS) {
      await at(viewport, "/gallery");
      assert.deepEqual((await browser.evaluate<string[]>(tiles)).sort(), DRAWN_ASSETS, viewport.name);
      assert.deepEqual(
        await browser.evaluate(
          "[...document.querySelectorAll('.kind-group h2')].map((h) => h.textContent.trim().replace(/\\s+/g, ' '))",
        ),
        ["prop 6", "weapon 1"],
        viewport.name,
      );
      const images = await browser.evaluate<{ lazy: boolean; thumb: boolean; sized: boolean }>(
        "(() => { const all = [...document.querySelectorAll('.gallery-tile img')]; return { lazy: all.every((i) => i.loading === 'lazy'), thumb: all.every((i) => new URL(i.src).pathname.startsWith('/p/default/thumb/') && i.src.endsWith('w=160')), sized: all.every((i) => i.getAttribute('width') && i.getAttribute('height')) }; })()",
      );
      assert.deepEqual(images, { lazy: true, thumb: true, sized: true }, viewport.name);
    }
    await at(phones[0], "/gallery");
    await press("[data-filter=status][data-value=approved]");
    assert.deepEqual(await browser.evaluate(tiles), ["floor_lamp"]);
    await press("[data-filter=status][data-value=approved]");
    await browser.evaluate("document.querySelector('#asset-search').focus()");
    await browser.type("vase");
    assert.deepEqual(await browser.evaluate(tiles), ["cracked_vase"]);
  });

  test("a gallery asset shows its current views large, its earlier rounds, and a way to review it", async () => {
    for (const viewport of [desktop, phones[0], landscapes[0]]) {
      await at(viewport, "/gallery");
      await press(".gallery-tile[data-asset=round_table]");
      await browser.until(GALLERY_READY, "the asset page");
      assert.deepEqual(
        await browser.evaluate(
          "[...document.querySelectorAll('.gallery-views [data-lightbox]')].map((b) => b.dataset.view)",
        ),
        ["front", ...SIDE_VIEWS],
        viewport.name,
      );
      assert.deepEqual(
        await browser.evaluate(
          "[...document.querySelectorAll('.timeline li')].map((li) => [li.dataset.round, li.querySelectorAll('img').length, Boolean(li.querySelector('.current'))])",
        ),
        [
          ["m1", 4, true],
          ["m0", 1, false],
        ],
        viewport.name,
      );
      await press(".gallery-views [data-lightbox]");
      await browser.until("!document.querySelector('#lightbox').hidden", "the viewer");
      assert.match(
        await browser.evaluate<string>("new URL(document.querySelector('#lightbox img').src).pathname"),
        /^\/p\/default\/img\/round_table\//,
        viewport.name,
      );
      await browser.key("Escape");
      assert.equal(
        await browser.evaluate(
          "document.querySelector('.gallery-asset [data-action=approve], .gallery-asset textarea')",
        ),
        null,
        "the gallery only shows",
      );
      await press(".gallery-asset a.to-review");
      await browser.until(ASSET_READY, "the review page of the asset");
      assert.deepEqual(
        await browser.evaluate(`[location.pathname, ${shownAsset}]`),
        ["/p/default/review/all", "round_table"],
        viewport.name,
      );
    }
  });

  test("every preview shows the whole image, tall, wide or square, at desktop and phone sizes", async () => {
    const pages = [
      "/review",
      "/review/waiting",
      "/review/approved",
      "/review/all",
      "/gallery",
      ONE_ASSET,
      GALLERY_ASSET,
    ];
    const cropped: string[] = [];
    for (const viewport of [desktop, phones[0], landscapes[0]]) {
      for (const page of pages) {
        await at(viewport, page);
        const fits = await browser.evaluate<string[]>(
          "[...new Set([...document.querySelectorAll('img')].map((i) => getComputedStyle(i).objectFit))]",
        );
        assert.deepEqual(fits, ["contain"], `${viewport.name} ${page}`);
        const shown = await cornersShown(browser, "main img");
        assert.ok(shown.length > 0, `${viewport.name} ${page} shows no image`);
        for (const { image, missing } of shown)
          if (missing.length) cropped.push(`${viewport.name} ${page} ${image}: ${missing.join(", ")}`);
      }
    }
    assert.deepEqual(cropped, []);
  });

  test("a comment on an approved asset reopens the view it tags and leaves the others approved", async () => {
    await at(phones[1], "/review/all?asset=floor_lamp");
    await browser.tap("[data-action=focus-comment]");
    await browser.until("document.activeElement.id === 'comment-text'", "the comment box to take focus");
    await browser.type("@back straighten the handle");
    await press("[data-action=comment]");
    await browser.open(`${base}/overview`, READY["/overview"]);
    type Views = Record<string, { approved: boolean }>;
    let views: Views | undefined;
    for (let i = 0; i < 50 && !views; i++) {
      const review = (await (await fetch(`${base}/api/review`)).json()) as {
        commented: { asset: string; views: Views }[];
      };
      views = review.commented.find((item) => item.asset === "floor_lamp")?.views;
      if (!views) await new Promise((r) => setTimeout(r, 100));
    }
    assert.deepEqual(Object.fromEntries(Object.entries(views ?? {}).map(([view, v]) => [view, v.approved])), {
      front: true,
      back: false,
      left: true,
      right: true,
    });
  });
  test("a Fleet card clamps long Question text to two lines and fits a phone", async () => {
    for (const viewport of [desktop, ...phones, ...landscapes]) {
      await at(viewport, "/fleet");
      const card = await browser.evaluate<{
        width: number;
        lines: number[];
        height: number;
        overflow: string[];
        clipped: string[];
        focusedLines: number;
      }>(`(() => {
        const visible = ${VISIBLE};
        const task = document.querySelector(".task");
        const texts = [...task.querySelectorAll(".question-text")];
        return {
          width: innerWidth,
          lines: texts.map((e) => Math.round(e.getBoundingClientRect().height / parseFloat(getComputedStyle(e).lineHeight))),
          height: Math.round(task.getBoundingClientRect().height),
          overflow: [task, ...task.querySelectorAll("*")].filter(visible).filter((e) => e.getBoundingClientRect().right > Math.min(innerWidth, task.getBoundingClientRect().right) + 1).map((e) => e.tagName + "." + e.className),
          clipped: ${viewport.touch} ? [...task.querySelectorAll("*")].filter(visible).filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.tagName + "." + e.className) : [],
          focusedLines: (() => { texts[0].focus(); const r = Math.round(texts[0].getBoundingClientRect().height / parseFloat(getComputedStyle(texts[0]).lineHeight)); texts[0].blur(); return r; })(),
        };
      })()`);
      assert.equal(card.width, viewport.width, `${viewport.name} the page keeps the device width`);
      assert.deepEqual(card.overflow, [], `${viewport.name} nothing runs past the card`);
      assert.deepEqual(card.clipped, [], `${viewport.name} no text is cut off sideways`);
      if (!landscapes.includes(viewport))
        assert.ok(card.height < viewport.height / 2, `${viewport.name} card height ${card.height}`);
      assert.deepEqual(card.lines, [2, 2], `${viewport.name} question lines`);
      assert.ok(card.focusedLines > 2, `${viewport.name} a focused Question shows its full text`);
    }
  });
});
