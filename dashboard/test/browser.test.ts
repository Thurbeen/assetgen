import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Browser, cornersShown, findChromium, markedPng, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const ACTIVITY_READY = "document.querySelector('#gpu .chart') && !document.querySelector('#rentals .empty')";
const READY: Record<string, string> = {
  "/pipeline": "document.querySelector('.pipeline-lower')",
  "/overview": ACTIVITY_READY,
  "/ideas": "document.querySelector('#main .empty-state')",
  "/monitor": ACTIVITY_READY,
  "/monitor/qa": "document.querySelector('.finding')",
  "/review": "document.querySelector('.inbox-item')",
  "/review?gate=images": "document.querySelector('.stage img')",
  "/review/waiting": "document.querySelector('.asset-tile')",
  "/review/approved": "document.querySelector('.asset-tile')",
  "/review/all": "document.querySelector('.asset-tile')",
  "/gallery": "document.querySelector('.gallery-tile img')",
  "/runs": "document.querySelector('.empty')",
  "/workflow": "document.querySelector('.pipeline-lower')",
  "/settings": "document.querySelector('.settings-nav [aria-current=\"page\"]')",
  "/settings/projects": "document.querySelector('.project-row')",
  "/settings/access": "document.querySelector('.pf-page')",
  "/settings/style": "document.querySelector('.swatch')",
};
const ROUTES = Object.keys(READY);
const NAV_ROUTES = ROUTES.filter((path) => !path.startsWith("/settings"));
const ASSET_READY = "document.querySelector('.stage img')";
const ONE_ASSET = "/review/all?asset=cracked_vase";
const GALLERY_READY = "document.querySelector('.asset-hero img') && document.querySelector('.timeline li')";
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
const SIDEBAR_ROUTES: Record<string, string> = {
  Ideas: "/ideas",
  Pipeline: "/pipeline",
  Review: "/review",
  Assets: "/assets",
  Activity: "/activity",
  Settings: "/settings",
};
const SIDEBAR_ENTRIES = Object.keys(SIDEBAR_ROUTES);
const MOVED: Record<string, string> = {
  "/start": "/pipeline",
  "/workflow": "/pipeline",
  "/gallery": "/assets",
  "/review/waiting": "/assets",
  "/review/approved": "/assets",
  "/review/all": "/assets",
  "/runs": "/activity",
  "/monitor": "/activity",
  "/monitor/qa": "/activity",
  "/overview": "/activity",
};
const placeOf = (route: string) => {
  const path = route.split("?")[0] as string;
  const moved = MOVED[path] ?? path;
  return Object.entries(SIDEBAR_ROUTES).find(([, own]) => moved === own || moved.startsWith(`${own}/`))?.[0];
};
const REVIEW_ROUTES = ["/review", "/review/waiting", "/review/approved", "/review/all"];
const SIDE_VIEWS = ["back", "left", "right"];
const MIN_TOUCH_TARGET = 44;
const MIN_TEXT_CONTRAST = 4.5;
const PHONE_KEYBOARD_SHARE = 0.45;

const IMAGE_SHAPES = [markedPng(1200, 1200), markedPng(1600, 800), markedPng(800, 1600)];
const SMALLER_THAN_ANY_VIEWER = markedPng(240, 160);

const KEEPS_THE_LIVE_UPDATE = `window.EventSource = class extends EventSource {
  constructor(url) {
    super(url);
    window.live = this;
    this.addEventListener("update", ({ data }) => { window.lastUpdate = data; });
  }
};`;
const decidedElsewhere = (asset: string) => `{
  const without = (value) => Array.isArray(value)
    ? value.filter((each) => each?.asset !== ${JSON.stringify(asset)}).map(without)
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, each]) => [key, without(each)])) : value;
  const ask = window.fetch;
  window.answersWithoutIt = 0;
  window.fetch = async (url, options) => {
    const answer = await ask(url, options);
    if (!/api\\/(review|inbox)$/.test(String(url))) return answer;
    const changed = new Response(JSON.stringify(without(await answer.json())), { headers: { "Content-Type": "application/json" } });
    window.answersWithoutIt += 1;
    return changed;
  };
  const update = JSON.parse(window.lastUpdate);
  update.summary.counts.changedElsewhere = 1;
  window.live.dispatchEvent(new MessageEvent("update", { data: JSON.stringify(update) }));
}`;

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
  });
  return config;
}

const chromium = findChromium();
const touchViewports = VIEWPORTS.filter((v) => v.touch);
const phones = VIEWPORTS.filter((v) => v.touch && v.width < v.height);
const landscapes = VIEWPORTS.filter((v) => v.touch && v.width > v.height);
const barred = VIEWPORTS.filter((v) => v.width <= 760 && v.height > 500);
const railed = VIEWPORTS.filter((v) => !barred.includes(v));
const desktop = VIEWPORTS[0];

const VISIBLE = `(e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 1 && r.height > 1 && s.visibility !== "hidden" && s.display !== "none" && !e.closest("[hidden]") && !e.closest(".sr-only"); }`;
const SIDEBAR = `(() => {
  const visible = ${VISIBLE};
  const side = document.querySelector("#side");
  const entries = [...side.querySelectorAll("[data-entry]")];
  return {
    shown: side !== null && visible(side) && side.getBoundingClientRect().left === 0,
    top: [...side.querySelector(".side-head").children].map((e) => e.matches(".project-mark") ? "mark" : e.matches(".switcher") ? "switcher" : e.tagName),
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

describe("thurcast dashboard in a browser", {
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
    root = mkdtempSync(join(tmpdir(), "thurcast-dashboard-browser-"));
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

  const smallTouchTargets = () =>
    browser.evaluate<string[]>(`(() => {
    const visible = ${VISIBLE}; const name = ${NAME};
    return [...document.querySelectorAll("a, button, select, summary, textarea, input")].filter(visible).filter((e) => !e.closest("main p, main li, main dd, main .pf-note, main .pf-fact small") || e.matches("button, input, select"))
      .map((e) => { const r = e.getBoundingClientRect(); return { n: name(e), w: Math.round(r.width), h: Math.round(r.height) }; })
      .filter((x) => x.w < ${MIN_TOUCH_TARGET} || x.h < ${MIN_TOUCH_TARGET}).map((x) => x.n + " " + x.w + "x" + x.h);
  })()`);

  test("every touch target is at least 44 px on touch screens", async () => {
    for (const viewport of touchViewports)
      for (const route of PAGES) {
        await at(viewport, route);
        assert.deepEqual(await smallTouchTargets(), [], `${viewport.name} ${route}`);
      }
  });

  test("every touch target of the Pipeline page is at least 44 px before the web fonts are there", async () => {
    await browser.send("Network.enable");
    await browser.send("Network.setBlockedURLs", { urls: ["*.woff2"] });
    try {
      for (const viewport of touchViewports) {
        await at(viewport, "/pipeline");
        assert.deepEqual(await smallTouchTargets(), [], viewport.name);
      }
    } finally {
      await browser.send("Network.setBlockedURLs", { urls: [] });
    }
  });

  test("on a wide screen every page shows the icon rail with every entry and marks the current one", async () => {
    for (const viewport of railed) {
      for (const route of [...NAV_ROUTES, "/settings"]) {
        await at(viewport, route);
        const side = await browser.evaluate<Sidebar>(SIDEBAR);
        assert.ok(side.shown, `${viewport.name} ${route}: the rail shows at the left edge`);
        assert.deepEqual(side.top, ["mark"], `${viewport.name} ${route}: its top`);
        assert.deepEqual(side.entries, SIDEBAR_ENTRIES, `${viewport.name} ${route}: its entries`);
        assert.ok(side.inView, `${viewport.name} ${route}: every entry sits in the viewport`);
        assert.deepEqual(side.current, [placeOf(route)], `${viewport.name} ${route}: the current page is marked`);
        assert.deepEqual(side.hrefs, SIDEBAR_ROUTES, `${viewport.name} ${route}: where the entries lead`);
      }
    }
  });

  test("on a phone every place is one tap away, with no menu button", async () => {
    for (const viewport of barred) {
      for (const route of ["/pipeline", "/monitor/qa", "/settings"]) {
        await at(viewport, route);
        const bar = await browser.evaluate<Sidebar & { menus: number; small: string[] }>(`(() => {
          const visible = ${VISIBLE};
          const found = ${SIDEBAR};
          const shown = [...document.querySelectorAll("#side [data-entry]")].filter(visible);
          return { ...found, menus: [...document.querySelectorAll('[data-action="menu"]')].filter(visible).length,
            small: shown.map((e) => [e.dataset.entry, e.getBoundingClientRect()]).filter(([, r]) => r.width < ${MIN_TOUCH_TARGET} || r.height < ${MIN_TOUCH_TARGET}).map(([n]) => n) };
        })()`);
        assert.equal(bar.menus, 0, `${viewport.name} ${route}: no menu button`);
        for (const place of ["Ideas", "Pipeline", "Review", "Assets", "Activity", "Settings"])
          assert.ok(bar.entries.includes(place), `${viewport.name} ${route}: ${place} shows`);
        assert.ok(bar.inView, `${viewport.name} ${route}: every entry sits in the viewport`);
        assert.deepEqual(bar.small, [], `${viewport.name} ${route}: every entry is a full touch target`);
        assert.deepEqual(bar.current, [placeOf(route)], `${viewport.name} ${route}: the current page is marked`);
      }
      await browser.tap('#side [data-entry="Activity"]');
      await browser.until("location.pathname === '/p/default/activity'", `${viewport.name}: one tap reaches Activity`);
      await browser.tap('#side [data-entry="Settings"]');
      await browser.until(
        "location.pathname.startsWith('/p/default/settings')",
        `${viewport.name}: one tap reaches Settings`,
      );
    }
  });

  test("every page shows the project's mark, and its name at 360 wide", async () => {
    for (const viewport of [desktop, phones[0]]) {
      for (const route of PAGES) {
        await at(viewport, route);
        const shown = await browser.evaluate<{ mark: string; name: boolean }>(`(() => {
          const visible = ${VISIBLE};
          const inView = (e) => { const r = e.getBoundingClientRect(); return visible(e) && r.left >= 0 && r.right <= innerWidth + 1 && r.top >= 0 && r.bottom <= innerHeight + 1; };
          const mark = [...document.querySelectorAll(".project-mark")].find(inView);
          const name = [...document.querySelectorAll(".switcher summary b")].find(inView);
          return { mark: mark ? mark.textContent.trim() : "", name: name ? name.textContent.trim() === "Fixture Store" : false };
        })()`);
        assert.equal(shown.mark, "FS", `${viewport.name} ${route}: the project's mark`);
        if (viewport === phones[0]) assert.ok(shown.name, `${viewport.name} ${route}: the project's name is on screen`);
      }
    }
  });

  test("there is one navigation: no top-bar links and no second menu at any size", async () => {
    for (const viewport of VIEWPORTS) {
      await at(viewport, "/monitor");
      const outside = await browser.evaluate<string[]>(`(() => {
        const visible = ${VISIBLE};
        return [...document.querySelectorAll("nav, #tabs, .primary-nav")].filter(visible).filter((e) => !e.closest("#side, #main")).map((e) => e.id || e.className)
          .concat([...document.querySelectorAll("a[data-nav]")].filter(visible).filter((a) => !a.closest("#side, #main, dialog, .waiting-pill, .machine-pulse")).map((a) => a.getAttribute("href")));
      })()`);
      assert.deepEqual(outside, [], `${viewport.name}: navigation outside the menu`);
      assert.equal(
        await browser.evaluate<number>(`document.querySelectorAll('nav[aria-label="Places"]').length`),
        1,
        viewport.name,
      );
    }
  });

  test("the machine pulse shows in the rail and in the phone's top bar, with nothing over it", async () => {
    for (const viewport of [desktop, phones[0]]) {
      await at(viewport, "/overview");
      const onTop = await browser.evaluate<boolean>(`(() => {
        const pill = [...document.querySelectorAll(".machine-pulse")].find(${VISIBLE});
        if (!pill) return false;
        const r = pill.getBoundingClientRect();
        return r.top >= 0 && r.bottom <= innerHeight && pill.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
      })()`);
      assert.ok(onTop, viewport.name);
    }
  });

  test("each page holds exactly one coral control at rest, and nothing else is coral", async () => {
    const wrong: string[] = [];
    for (const viewport of [desktop, phones[0]]) {
      for (const route of PAGES) {
        await at(viewport, route);
        const coralOf = `(() => {
          const visible = ${VISIBLE}; const name = ${NAME};
          const probe = document.createElement("i");
          probe.style.color = "var(--coral)";
          document.body.append(probe);
          const tone = getComputedStyle(probe).color;
          probe.remove();
          const ownText = (e) => [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
          const wears = (e) => { const s = getComputedStyle(e); return s.backgroundColor === tone || (s.color === tone && ownText(e)) || (s.borderTopColor === tone && parseFloat(s.borderTopWidth) > 0); };
          const coral = [...document.querySelectorAll("body *")].filter(visible).filter(wears);
          return coral.filter((e) => !coral.some((outer) => outer !== e && outer.contains(e)))
            .map((e) => (e.matches("a, button, summary, input") ? "control " : "") + name(e));
        })()`;
        await browser.until(`${coralOf}.length === 1`, `${route} to settle`, 3000).catch(() => undefined);
        const coral = await browser.evaluate<string[]>(coralOf);
        if (coral.length !== 1 || !coral[0].startsWith("control "))
          wrong.push(`${viewport.name} ${route}: [${coral.join(" | ")}]`);
      }
    }
    assert.deepEqual(wrong, []);
  });

  test("a review status chip wears one of the six state tokens", async () => {
    await browser.viewport(desktop);
    await browser.open(`${base}/assets`, "document.querySelector('.asset-tile')");
    const chips = await browser.evaluate<{ status: string; state: string }[]>(
      `[...document.querySelectorAll('.asset-chips [data-review-status]')].map((c) => ({ status: c.dataset.reviewStatus, state: c.dataset.state }))`,
    );
    assert.ok(chips.length > 0, "no review status chip on the grid");
    const states = ["queued", "running", "waiting-for-you", "blocked", "done", "failed"];
    for (const chip of chips) assert.ok(states.includes(chip.state), `${chip.status} wears ${chip.state}`);
  });

  test("Settings is one full-size entry in the menu, marked on its own page", async () => {
    for (const viewport of VIEWPORTS) {
      for (const route of ["/overview", "/settings"]) {
        await at(viewport, route);
        await browser.until(
          `[...document.querySelectorAll('#side a[data-entry="Settings"]')].some(${VISIBLE})`,
          `${viewport.name} ${route}: the Settings link to show`,
        );
        const links = await browser.evaluate<{ size: number[]; reachable: boolean; current: boolean }[]>(`(() => {
          const visible = ${VISIBLE};
          return [...document.querySelectorAll('#side a[data-entry="Settings"]')].filter(visible).map((a) => {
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
    await at(VIEWPORTS.find((v) => v.name === "landscape-667") as Viewport, "/overview");
    await browser.until(
      "Math.abs(document.getElementById('gpu').getBoundingClientRect().top - document.getElementById('bar').getBoundingClientRect().bottom - 12) <= 8",
      "the redirect to land on the GPU section, below the top bar",
    );
    await browser.evaluate(
      "(() => { const row = document.querySelector('#gpu a.link-row'); row.focus(); scrollTo(0, 240); window.focusedBefore = row; })()",
    );
    await browser.until("!window.focusedBefore.isConnected", "a live update to repaint Activity", 20000);
    assert.deepEqual(await browser.evaluate("[document.activeElement.className, scrollY]"), ["link-row", 240]);

    await at(phones[0], "/monitor/qa");
    await browser.evaluate(
      "(() => { document.querySelector('.finding-filters').open = true; document.querySelector('.filter-row').scrollLeft = 120; })()",
    );
    await browser.evaluate("document.querySelector('[data-filter=redrawn]').click()");
    assert.equal(await browser.evaluate("document.querySelector('.filter-row').scrollLeft"), 120);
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
    await browser.evaluate("document.querySelector('#side a[href=\"/p/default/activity\"]').click()");
    await browser.until("location.pathname === '/p/default/activity'", "the Activity page");
    assert.equal(
      await browser.evaluate(
        "document.activeElement.tagName + ':' + document.activeElement.getAttribute('aria-label')",
      ),
      "MAIN:Activity",
    );
    await browser.evaluate("new Promise((done) => setTimeout(done, 300))");
    assert.equal(await browser.evaluate("document.activeElement.tagName"), "MAIN");
    for (const route of ROUTES) {
      await at(desktop, route);
      assert.equal(await browser.evaluate("document.querySelectorAll('h1').length"), 1, route);
    }
  });

  test("on a phone the image, the view strip and Approve fit one screen, in portrait and in landscape", async () => {
    for (const viewport of touchViewports) {
      await at(viewport, "/review?gate=images");
      const fit = await browser.evaluate<Record<string, boolean>>(`(() => {
        const inView = (selector) => { const r = document.querySelector(selector).getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight + 1 && r.left >= 0 && r.right <= innerWidth + 1; };
        return { image: inView(".stage"), approve: inView("[data-action=approve]"), comment: inView("[data-action=focus-comment], #comment-text") };
      })()`);
      assert.deepEqual(fit, { image: true, approve: true, comment: true }, viewport.name);
    }
  });

  test("a sideways swipe changes the view, a vertical drag does not, and the next asset is a tap away", async () => {
    const [phone] = phones;
    await at(phone, "/review?gate=images");
    const view = "document.querySelector('.view[aria-pressed=true]').dataset.view";
    const stage = await browser.evaluate<{ x: number; y: number }>(
      "(() => { const r = document.querySelector('.stage').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()",
    );
    assert.equal(await browser.evaluate(view), "front");
    await browser.drag({ x: stage.x + 100, y: stage.y }, { x: stage.x - 100, y: stage.y });
    await browser.until(`${view} === "back"`, "the swipe to show the back view");
    await browser.drag({ x: stage.x + 40, y: stage.y + 100 }, { x: stage.x - 30, y: stage.y - 100 });
    assert.equal(await browser.evaluate(view), "back");
    const asset = "document.querySelector('.panel h2').textContent.trim()";
    const first = await browser.evaluate<string>(asset);
    await browser.evaluate("document.querySelector('[data-action=next-asset]').click()");
    assert.notEqual(await browser.evaluate(asset), first);
    await browser.evaluate("document.querySelector('[data-action=prev-asset]').click()");
    assert.equal(await browser.evaluate(asset), first);
  });

  test("a swipe still counts when the page redraws under the finger", async () => {
    await at(phones[0], "/review?gate=images");
    const view = "document.querySelector('.view[aria-pressed=true]').dataset.view";
    const { x, y } = await browser.evaluate<{ x: number; y: number }>(
      "(() => { const r = document.querySelector('.stage').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()",
    );
    const touch = (type: string, touchPoints: { x: number; y: number }[]) =>
      browser.send("Input.dispatchTouchEvent", { type, touchPoints });
    await touch("touchStart", [{ x: x + 100, y }]);
    await browser.evaluate(
      "(() => { const main = document.getElementById('main'); main.innerHTML = main.innerHTML; })()",
    );
    await touch("touchMove", [{ x: x - 100, y }]);
    await touch("touchEnd", []);
    await browser.until(`${view} === "back"`, "the swipe to show the back view");
  });

  test("a decision leaves the keyboard on the page, not on the next asset's Approve button", async () => {
    await at(desktop, "/review?gate=images");
    await browser.evaluate(
      "(() => { const b = document.querySelector('[data-action=approve]'); b.focus(); b.click(); })()",
    );
    assert.equal(await browser.evaluate("document.activeElement.tagName"), "MAIN");
    await browser.key("u");
    await browser.until("document.querySelector('.stepper span').textContent.startsWith('1 of 3')", "the undo");
  });

  for (const [path, approve, name] of [
    ["/review", "[data-action=inbox-approve-images]", "document.querySelector('.inbox-detail h2')?.textContent"],
    ["/review?gate=images", "[data-action=approve]", "document.querySelector('.review .panel h2')?.textContent"],
  ] as const)
    test(`drawn views decided elsewhere during the press on Approve approve no other image on ${path}`, async () => {
      const { identifier } = await browser.send("Page.addScriptToEvaluateOnNewDocument", {
        source: KEEPS_THE_LIVE_UPDATE,
      });
      try {
        await at(desktop, path);
        await browser.until(
          `window.lastUpdate && document.querySelector(${JSON.stringify(`${approve}:not(:disabled)`)})`,
          "an image to approve",
        );
        const shown = await browser.evaluate<string>(name);
        const point = await browser.evaluate<{ x: number; y: number }>(
          `(() => { const button = document.querySelector(${JSON.stringify(approve)}); button.scrollIntoView({ block: "center" }); const box = button.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()`,
        );
        const mouse = (type: string) =>
          browser.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
        await mouse("mousePressed");
        await browser.evaluate(decidedElsewhere(shown));
        await browser.until("window.answersWithoutIt > 0", "the page to read its list again");
        await sleep(200);
        await mouse("mouseReleased");
        await browser.until(`${name} !== ${JSON.stringify(shown)}`, "the next image");
        const said = await browser.evaluate<string[]>(
          "[...document.querySelectorAll('.toast')].map((toast) => toast.textContent)",
        );
        assert.deepEqual(said, [`Not recorded: the page had moved on from ${shown}. Look again, then decide.`]);
      } finally {
        await browser.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
      }
    });

  const answersInThePage = (change: string) => `{
    window.sent = [];
    window.gone = new Set();
    const ask = window.fetch;
    window.fetch = async (url, options) => {
      const json = (value) => new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });
      if (options?.method === "POST") {
        window.sent.push({ ...JSON.parse(options.body), click: options.headers["Decision-Id"] });
        return window.holdsDecisions ? new Promise(() => {}) : json({});
      }
      const answer = await ask(url, options);
      if (window.holdsSummary && String(url).endsWith("/api/summary")) {
        await new Promise((release) => { window.releaseSummary = release; });
        window.releaseSummary = undefined;
      }
      if (!String(url).endsWith("/api/review")) return answer;
      const review = await answer.json();
      for (const [key, list] of Object.entries(review))
        if (Array.isArray(list)) review[key] = list.filter(({ asset }) => !window.gone.has(asset)).map(${change});
      return json(review);
    };
  }`;
  const COMMENT_BOX = "document.querySelector('#comment-text')";
  const REVIEWED_ASSET = "document.querySelector('.review .panel h2')?.textContent";
  const TOASTS = "[...document.querySelectorAll('.toast')].map((toast) => toast.textContent).join()";

  test("a typed comment stays with its image when the review moves on by itself", async () => {
    const written = () => browser.evaluate<string>(`${COMMENT_BOX}.value`);
    const shown = () => browser.evaluate<string>(REVIEWED_ASSET);
    await at(desktop, "/review?gate=images");
    await browser.until("document.querySelector('[data-action=approve]:not(:disabled)')", "an image to approve");
    const approved = await shown();
    await browser.key("j");
    const commented = await shown();
    await browser.key("j");
    const following = await shown();
    await browser.evaluate(`${COMMENT_BOX}.focus()`);
    await browser.type("taller legs");
    await browser.evaluate(`${COMMENT_BOX}.blur()`);
    await browser.key("k");
    await browser.key("k");
    await browser.evaluate(answersInThePage("(item) => item"));
    await browser.key("a");
    await browser.until(`${REVIEWED_ASSET} === ${JSON.stringify(commented)}`, "the next image");
    await browser.evaluate(`{
      window.gone = new Set(${JSON.stringify([approved, commented])});
      window.holdsSummary = true;
      ${COMMENT_BOX}.focus();
    }`);
    await browser.type("a wider ba");
    await browser.until("window.releaseSummary", "the new review, not drawn yet", 15_000);
    await browser.type("s");
    await browser.type("e");
    await browser.evaluate("window.holdsSummary = false; window.releaseSummary()");
    await browser.until(`${REVIEWED_ASSET} === ${JSON.stringify(following)}`, "the image after it");
    assert.equal(await written(), "taller legs", "its box keeps its own comment");
    assert.match(await browser.evaluate<string>(TOASTS), new RegExp(`moved on from ${commented}.*not sent`));

    await browser.type("!");
    await browser.key("Enter", 2);
    await browser.evaluate("window.dispatchEvent(new Event('pagehide'))");
    await sleep(300);
    const sent = await browser.evaluate<{ asset: string; decision: string }[]>("window.sent");
    assert.deepEqual(
      sent.map(({ asset, decision }) => [asset, decision]),
      [[approved, "approve"]],
    );

    await browser.evaluate(`${COMMENT_BOX}.blur(); ${COMMENT_BOX}.focus()`);
    await browser.type(", rounder");
    assert.match(await written(), /, rounder/, "the box takes a comment on the image it shows");

    await browser.evaluate(`{
      window.gone.delete(${JSON.stringify(commented)});
      window.gone.add(${JSON.stringify(following)});
      document.querySelector("[data-action=approve]").click();
    }`);
    await browser.until(
      `${REVIEWED_ASSET} === ${JSON.stringify(commented)} || document.querySelector("[data-action=prev-asset]:not(:disabled)")?.click()`,
      "the commented image again",
      15_000,
    );
    assert.equal(await written(), "a wider base", "its comment comes back with it");
  });

  test("a comment typed when the last image leaves the review is said to be not sent", async () => {
    await at(desktop, "/review?gate=images");
    await browser.until("document.querySelector('[data-action=approve]:not(:disabled)')", "an image to approve");
    const approved = await browser.evaluate<string>(REVIEWED_ASSET);
    await browser.evaluate(answersInThePage("(item) => item"));
    await browser.key("a");
    await browser.until(`${REVIEWED_ASSET} !== ${JSON.stringify(approved)}`, "the next image");
    const commented = await browser.evaluate<string>(REVIEWED_ASSET);
    await browser.evaluate(`window.gone = { has: () => true }; ${COMMENT_BOX}.focus()`);
    await browser.type("a wider base");
    await browser.until(`!${COMMENT_BOX}`, "the last image to leave", 15_000);
    assert.match(await browser.evaluate<string>(TOASTS), new RegExp(`moved on from ${commented}.*not sent`));
  });

  test("what is added to a comment after it was sent is kept", async () => {
    await at(desktop, "/review/all?asset=rusted_gate");
    await browser.until(COMMENT_BOX, "the comment box");
    await browser.evaluate(answersInThePage("(item) => item"));
    await browser.evaluate(`${COMMENT_BOX}.focus()`);
    await browser.type("a wider base");
    await browser.key("Enter", 2);
    assert.equal(await browser.evaluate(REVIEWED_ASSET), "rusted_gate");
    await browser.evaluate(`${COMMENT_BOX}.focus()`);
    await browser.type(" and a latch");
    const written = await browser.evaluate(`${COMMENT_BOX}.value`);
    await browser.evaluate(`${COMMENT_BOX}.blur()`);
    await browser.until("window.sent.length", "the comment to be sent", 15_000);
    await sleep(500);
    assert.equal(await browser.evaluate(`${COMMENT_BOX}.value`), written);
  });

  for (const [page, focus] of [
    ["/review/all?asset=armchair", "focus"],
    ["/review/all?asset=armchair", "blur"],
    ["/review?gate=images", "blur"],
  ])
    test(`a new version takes over the comment typed on the one before it: ${page}, ${focus}`, async () => {
      await at(desktop, page);
      await browser.until("document.querySelector('[data-action=approve]:not(:disabled)')", "an image to approve");
      const approved = await browser.evaluate<string>(REVIEWED_ASSET);
      await browser.evaluate(answersInThePage(`(item) => ({ ...item, round: item.round + window.version })`));
      await browser.evaluate("window.version = '-new'");
      await browser.key("a");
      await browser.until(`${REVIEWED_ASSET} !== ${JSON.stringify(approved)}`, "the next image");
      const commented = await browser.evaluate<string>(REVIEWED_ASSET);
      await browser.evaluate(`${COMMENT_BOX}.focus()`);
      await browser.type("a thinner neck");
      await browser.evaluate(`${COMMENT_BOX}.${focus}()`);
      await browser.until(`${COMMENT_BOX}?.dataset.belongsTo.endsWith("-new")`, "the new version", 15_000);
      await browser.until(
        `${REVIEWED_ASSET} === ${JSON.stringify(commented)} || document.querySelector("[data-action=next-asset]:not(:disabled)")?.click()`,
        "the commented image",
        15_000,
      );
      assert.equal(await browser.evaluate(`${COMMENT_BOX}.value`), "a thinner neck");
      assert.match(await browser.evaluate<string>(TOASTS), new RegExp(`${commented} has a new version`));
      if (focus === "blur") return;
      await browser.key("Enter", 2);
      assert.doesNotMatch(await browser.evaluate<string>(TOASTS), /Comment sent/);
    });

  describe("a live update that arrives while a person comments", () => {
    let identifier: unknown;
    before(async () => {
      ({ identifier } = await browser.send("Page.addScriptToEvaluateOnNewDocument", { source: KEEPS_THE_LIVE_UPDATE }));
    });
    after(() => browser.send("Page.removeScriptToEvaluateOnNewDocument", { identifier }));

    const sendAComment = async () => {
      await at(desktop, "/review/all?asset=rusted_gate");
      await browser.until(`window.lastUpdate && ${COMMENT_BOX}`, "the comment box");
      await browser.evaluate(
        answersInThePage(
          `(item) => item.asset === "rusted_gate" ? { ...item, round: item.round + (window.version ?? "") } : item`,
        ),
      );
      await browser.evaluate(`${COMMENT_BOX}.focus()`);
      await browser.type("a wider base");
      await browser.key("Enter", 2);
    };
    const theNewVersionArrives = () => aLiveUpdateArrives("-new");
    const aLiveUpdateArrives = (version: string) =>
      browser.evaluate(`{
        window.version = "${version}";
        const update = JSON.parse(window.lastUpdate);
        update.summary.counts.changedElsewhere = 1;
        window.live.dispatchEvent(new MessageEvent("update", { data: JSON.stringify(update) }));
      }`);

    test("shows the text it takes over in the box the person is in", async () => {
      await sendAComment();
      await browser.evaluate(`${COMMENT_BOX}.focus()`);
      await browser.type(" and a latch");
      const written = await browser.evaluate(`${COMMENT_BOX}.value`);
      await browser.evaluate(`${COMMENT_BOX}.blur()`);
      await theNewVersionArrives();
      await browser.until(`${COMMENT_BOX}?.dataset.belongsTo.endsWith("-new")`, "the new version", 8000);
      await browser.evaluate(`${COMMENT_BOX}.focus()`);
      await browser.until(`/rusted_gate has a new version/.test(${TOASTS})`, "the take-over", 15_000);
      await browser.type("x");
      assert.equal(await browser.evaluate(`${COMMENT_BOX}.value`), written);
    });

    test("leaves the person typing when their comment starts with an empty line", async () => {
      await at(desktop, "/review/all?asset=rusted_gate");
      await browser.until(`window.lastUpdate && ${COMMENT_BOX}`, "the comment box");
      await browser.evaluate(`window.firstBox = ${COMMENT_BOX}; ${COMMENT_BOX}.focus()`);
      await browser.type("\n a wider");
      await aLiveUpdateArrives("");
      await browser.until(`${COMMENT_BOX} !== window.firstBox`, "the page to be drawn again");
      await browser.type(" base");
      assert.equal(await browser.evaluate(`${COMMENT_BOX}.value`), "\n a wider base");
    });

    test("does not take over the comment that is on its way", async () => {
      await sendAComment();
      await browser.evaluate("window.holdsDecisions = true");
      await browser.key("k");
      await browser.key("a");
      await browser.until("window.sent.length", "the comment on its way");
      await browser.evaluate(`document.querySelector("[data-action=next-asset]:not(:disabled)")?.click()`);
      await theNewVersionArrives();
      await browser.until(`${COMMENT_BOX}?.dataset.belongsTo === "rusted_gate|m1-new"`, "the new version", 8000);
      assert.equal(await browser.evaluate(`${COMMENT_BOX}.value`), "");
      assert.doesNotMatch(await browser.evaluate<string>(TOASTS), /has a new version/);
    });
  });

  test("a decision that is still unanswered is not sent again, and takes no second one", async () => {
    const approve = "document.querySelector('[data-action=approve]').click()";
    const flush = "window.dispatchEvent(new Event('pagehide'))";
    const decided = async () =>
      (await browser.evaluate<{ asset: string; decision: string }[]>("window.sent")).map((one) => [
        one.asset,
        one.decision,
      ]);
    await at(desktop, "/review/all?asset=rusted_gate");
    await browser.until(COMMENT_BOX, "the comment box");
    await browser.evaluate(answersInThePage("(item) => item"));
    await browser.evaluate(`window.holdsDecisions = true; ${COMMENT_BOX}.focus()`);
    await browser.type("a wider base");
    await browser.key("Enter", 2);
    await browser.evaluate(flush);
    assert.deepEqual(await decided(), [["rusted_gate", "comment"]]);
    await browser.evaluate(flush);
    await browser.evaluate(`${COMMENT_BOX}.focus()`);
    await browser.type(" and a latch");
    await browser.key("Enter", 2);
    await browser.evaluate(flush);
    assert.deepEqual(await decided(), [["rusted_gate", "comment"]]);
    assert.match(await browser.evaluate<string>(TOASTS), /rusted_gate is still being recorded/);

    await browser.evaluate(`${COMMENT_BOX}.blur()`);
    await browser.key("k");
    const other = await browser.evaluate<string>(REVIEWED_ASSET);
    await browser.evaluate(approve);
    await browser.evaluate(flush);
    assert.deepEqual(await decided(), [
      ["rusted_gate", "comment"],
      [other, "approve"],
    ]);
    const clicks = await browser.evaluate<string[]>("window.sent.map(({ click }) => click)");
    assert.equal(new Set(clicks.filter(Boolean)).size, 2, "each decision has an id of its own");
  });

  const comment = async (text: string) => {
    await browser.evaluate(`${COMMENT_BOX}.focus()`);
    await browser.type(text);
    await browser.key("Enter", 2);
  };
  const sentSoFar = () => browser.evaluate<{ groups?: { assets: string[] }[] }[]>("window.sent");

  test("a second comment in a row is refused, and stays in the box, until the first is answered", async () => {
    await at(desktop, "/review/all?asset=rusted_gate");
    await browser.until(COMMENT_BOX, "the comment box");
    await browser.evaluate(answersInThePage("(item) => item"));
    await browser.evaluate("window.holdsDecisions = true");
    await comment("a wider base");
    await comment(" and a latch");
    const toasts = await browser.evaluate<string>(TOASTS);
    assert.match(toasts, /rusted_gate is still being recorded/);
    assert.doesNotMatch(toasts, /Undo/, "a comment that was sent cannot be undone");
    await browser.evaluate(`${COMMENT_BOX}.blur()`);
    await browser.key("u");
    assert.doesNotMatch(await browser.evaluate<string>(TOASTS), /Undone/);
    await browser.evaluate("window.dispatchEvent(new Event('pagehide'))");
    assert.equal((await sentSoFar()).length, 1);
    assert.equal(await browser.evaluate(`${COMMENT_BOX}.value`), "a wider base and a latch");
  });

  test("a refused second comment with the words of the first stays in the box when the first is recorded", async () => {
    await at(desktop, "/review/all?asset=rusted_gate");
    await browser.until(COMMENT_BOX, "the comment box");
    await browser.evaluate(answersInThePage("(item) => item"));
    await comment("a wider base");
    await browser.evaluate(`{
      const answer = window.fetch;
      window.fetch = (url, options) =>
        options?.method === "POST"
          ? new Promise((resolve) => { window.answerNow = () => resolve(answer(url, options)); })
          : answer(url, options);
    }`);
    await comment("");
    assert.match(await browser.evaluate<string>(TOASTS), /rusted_gate is still being recorded/);
    for (const typed of ["a wider basex", "a wider base"])
      await browser.evaluate(
        `${COMMENT_BOX}.value = ${JSON.stringify(typed)}; ${COMMENT_BOX}.dispatchEvent(new Event("input", { bubbles: true }))`,
      );
    await browser.evaluate("window.answerNow()");
    await browser.until("window.sent.length", "the first comment to be recorded");
    await sleep(500);
    assert.equal(await browser.evaluate(`${COMMENT_BOX}.value`), "a wider base");
  });

  test("a decision of the Review page that gets no answer can be tried again under its id", async () => {
    await at(desktop, "/review");
    const approve = "[data-action=inbox-approve-images]";
    await browser.until(`document.querySelector('${approve}:not(:disabled)')`, "an image to approve");
    await browser.evaluate(answersInThePage("(item) => item"));
    await browser.evaluate(`{
      const later = window.setTimeout;
      window.setTimeout = (run, ms, ...more) => later(run, ms === 30000 ? 300 : ms, ...more);
      window.holdsDecisions = true;
      document.querySelector('${approve}').click();
      window.dispatchEvent(new Event("pagehide"));
    }`);
    await browser.until(`/has not answered/.test(${TOASTS})`, "the message");
    await browser.evaluate(
      "[...document.querySelectorAll('.toast button')].find((button) => /Try again/.test(button.textContent)).click()",
    );
    const clicks = await browser.evaluate<string[]>("window.sent.map(({ click }) => click)");
    assert.equal(clicks.length, 2);
    assert.equal(new Set(clicks).size, 1);
  });

  test("an image decided on the Review page takes no comment on its asset page until that is answered", async () => {
    const approve = "[data-action=inbox-approve-images]";
    await at(desktop, "/review");
    await browser.until(`document.querySelector('${approve}:not(:disabled)')`, "an image to approve");
    await browser.evaluate(answersInThePage("(item) => item"));
    const asset = await browser.evaluate<string>("document.querySelector('.inbox-detail h2').textContent");
    await browser.evaluate(`window.holdsDecisions = true; document.querySelector('${approve}').click()`);
    await browser.evaluate(`{
      history.pushState(null, "", location.pathname.replace(/review.*/, "assets?filter=all&asset=${asset}"));
      window.dispatchEvent(new PopStateEvent("popstate"));
    }`);
    await browser.until(COMMENT_BOX, "the page of the asset");
    await comment("a wider base");
    await browser.evaluate("window.dispatchEvent(new Event('pagehide'))");
    assert.deepEqual(
      (await sentSoFar()).map(({ groups }) => groups?.[0]?.assets),
      [[asset]],
    );
    assert.match(await browser.evaluate<string>(TOASTS), new RegExp(`${asset} is still being recorded`));
  });

  test("an image commented on its asset page does not wait on the Review page until that is answered", async () => {
    const listed = "[...document.querySelectorAll('.inbox-item')].map((item) => item.outerHTML).join()";
    await at(desktop, "/review");
    await browser.until("document.querySelector('.inbox-item')", "the waiting images");
    const asset = await browser.evaluate<string>("document.querySelector('.inbox-detail h2').textContent");
    assert.ok((await browser.evaluate<string>(listed)).includes(asset));
    await at(desktop, `/review/all?asset=${asset}`);
    await browser.until(COMMENT_BOX, "the comment box");
    await browser.evaluate(answersInThePage("(item) => item"));
    await browser.evaluate("window.holdsDecisions = true");
    await comment("a wider base");
    await browser.key("j");
    await browser.until(`${REVIEWED_ASSET} !== ${JSON.stringify(asset)}`, "another asset");
    await comment("taller legs");
    await browser.evaluate(`{
      history.pushState(null, "", location.pathname.replace(/assets.*/, "review"));
      window.dispatchEvent(new PopStateEvent("popstate"));
    }`);
    await browser.until("document.querySelector('.inbox-item')", "the waiting images again");
    assert.ok(!(await browser.evaluate<string>(listed)).includes(asset));
  });

  for (const when of ["before", "after"])
    test(`text typed ${when} an approval is kept, and said to be not sent`, async () => {
      const type = async () => {
        await browser.evaluate(`${COMMENT_BOX}.focus()`);
        await browser.type("a wider base");
        await browser.evaluate(`${COMMENT_BOX}.blur()`);
      };
      await at(desktop, "/review/all?asset=rusted_gate");
      await browser.until(COMMENT_BOX, "the comment box");
      await browser.evaluate(answersInThePage("(item) => item"));
      if (when === "before") await type();
      await browser.evaluate("document.querySelector('[data-action=approve]').click()");
      if (when === "after") await type();
      await browser.until("window.sent.length", "the approval to be sent", 15_000);
      await browser.until(`/rusted_gate.*not sent/.test(${TOASTS})`, "the message", 5000);
      assert.equal(await browser.evaluate(`${COMMENT_BOX}.value`), "a wider base");
    });

  test("Review approves drawn views on its stage with a stamp, and the same undo as the image review", async () => {
    await at(desktop, "/review");
    await browser.until(
      "document.querySelector('.rv-stage img') && document.querySelector('[data-action=inbox-approve-images]')",
      "drawn views on the stage",
    );
    const shown = "document.querySelector('.inbox-detail h2').textContent";
    const top = await browser.evaluate<string>(shown);
    await browser.key("ArrowRight");
    await browser.until(`${shown} !== ${JSON.stringify(top)}`, "a move along the queue");
    const first = await browser.evaluate<string>(shown);
    await browser.key("a");
    await browser.until("document.querySelector('.rv-stamp')", "the stamp");
    await browser.until(`${shown} !== ${JSON.stringify(first)}`, "the next asset");
    await browser.evaluate("document.querySelector('.toast .btn').click()");
    await browser.until(`${shown} === ${JSON.stringify(first)}`, "the undo brings it back");
  });

  test("the comment box and the view tags stay above a phone keyboard", async () => {
    for (const viewport of phones) {
      await at(viewport, "/review?gate=images");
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

  test("the display face is Bricolage Grotesque", async () => {
    await at(desktop, "/pipeline");
    assert.match(
      await browser.evaluate<string>("getComputedStyle(document.querySelector('#main h1')).fontFamily"),
      /^"?Bricolage Grotesque/,
    );
    assert.deepEqual(
      await browser.evaluate<string[]>(
        "[...new Set([...document.querySelectorAll('#app *')].map((e) => getComputedStyle(e).fontFamily).filter((f) => !/Bricolage Grotesque|Inter|JetBrains Mono|inherit/.test(f)))]",
      ),
      [],
      "every element uses one of the bundled faces",
    );
  });

  test("the fullscreen viewer is a dialog that traps focus and gives it back", async () => {
    await at(desktop, "/review?gate=images");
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
    for (const route of ["/monitor", "/overview", "/review?gate=images"]) {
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

  test("what waits for you breathes, and no animation runs for people who ask for less motion", async () => {
    const running =
      "document.getAnimations().filter((a) => a.playState === 'running').map((a) => a.animationName ?? a.constructor.name)";
    await at(desktop, "/pipeline");
    const moving = await browser.evaluate<string[]>(running);
    assert.ok(moving.includes("breathe"), `the waiting count breathes: ${moving.join(", ")}`);
    await browser.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    try {
      for (const route of ["/pipeline", "/monitor", "/review?gate=images", "/gallery"]) {
        await at(desktop, route);
        assert.deepEqual(await browser.evaluate<string[]>(running), [], route);
        const still = await browser.evaluate<string[]>(
          "[...document.querySelectorAll('#app *')].filter((e) => { const s = getComputedStyle(e); return (s.animationName !== 'none' && parseFloat(s.animationDuration) > 0.01) || parseFloat(s.transitionDuration) > 0.01; }).map((e) => e.className).slice(0, 5)",
        );
        assert.deepEqual(still, [], route);
      }
    } finally {
      await browser.send("Emulation.setEmulatedMedia", { features: [] });
    }
  });

  const cards = "[...document.querySelectorAll('.asset-tile')].map((c) => c.dataset.asset)";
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
    await press(".asset-tile");
    await browser.until("document.querySelector('.to-review')", "the asset panel");
    await press(".to-review");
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

  test("the gallery shows every asset with light thumbnails, and filters like All", async () => {
    const tiles = "[...document.querySelectorAll('.gallery-tile')].map((t) => t.dataset.asset)";
    for (const viewport of VIEWPORTS) {
      await at(viewport, "/gallery");
      assert.deepEqual((await browser.evaluate<string[]>(tiles)).sort(), DRAWN_ASSETS, viewport.name);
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
          "[...document.querySelectorAll('.gallery-views [data-action=hero-view]')].map((b) => b.dataset.view)",
        ),
        ["front", ...SIDE_VIEWS],
        viewport.name,
      );
      assert.ok(
        await browser.evaluate("Boolean(document.querySelector('details.asset-rounds:not([open]) .timeline li'))"),
        `${viewport.name}: rounds wait behind a closed fold`,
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
      await press(".asset-hero [data-lightbox]");
      await browser.until("!document.querySelector('#lightbox').hidden", "the viewer");
      assert.match(
        await browser.evaluate<string>("new URL(document.querySelector('#lightbox img').src).pathname"),
        /^\/p\/default\/img\/round_table\//,
        viewport.name,
      );
      await browser.key("Escape");
      assert.equal(
        await browser.evaluate("document.querySelector('.asset-view [data-action=approve], .asset-view textarea')"),
        null,
        "the gallery only shows",
      );
      await press(".asset-view a.to-review");
      await browser.until(ASSET_READY, "the review page of the asset");
      assert.deepEqual(
        await browser.evaluate(`[location.pathname, ${shownAsset}]`),
        ["/p/default/assets", "round_table"],
        viewport.name,
      );
      await browser.evaluate("history.back()");
      await browser.until(
        "document.querySelector('.asset-view h2')?.textContent === 'round_table'",
        "Back to the asset",
      );
    }
  });

  test("every preview shows the whole image, tall, wide or square, at desktop and phone sizes", async () => {
    const pages = [
      "/review?gate=images",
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
        const shown = await cornersShown(
          browser,
          page === GALLERY_ASSET ? ".asset-panel img:not(details:not([open]) *)" : "main img",
        );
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
});
