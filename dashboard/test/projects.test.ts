import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { fileOf, SMALL } from "../../brand/icons.ts";
import { loadDashboard } from "../src/config.ts";
import { Browser, findChromium, VIEWPORTS } from "./browser.ts";

const SERVER = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "server.ts");
const PNG = Buffer.from("\x89PNG fixture", "latin1");

const writeJson = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

function buildStore(root: string, name: string, assets: string[]): string {
  const store = join(root, name);
  writeJson(join(store, "_pipeline", "coverage.json"), {
    total: assets.length,
    covered: assets.length,
    partial: 0,
    missing: 0,
    rows: assets.map((id) => ({ id, kind: "prop", status: "covered", round: "r1", present: ["front"] })),
  });
  for (const id of assets) {
    mkdirSync(join(store, id, "concept", "r1"), { recursive: true });
    writeFileSync(join(store, id, "concept", "r1", "concept.png"), PNG);
    writeJson(join(store, id, "manifest.json"), {
      rounds: { r1: { stages: { concept: { files: { "concept/r1/concept.png": `sha-${id}` } } } } },
    });
  }
  return store;
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

async function startServer(
  args: string[],
  env: Record<string, string> = {},
): Promise<{ base: string; server: ChildProcess }> {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, [SERVER, ...args, "--host", "127.0.0.1", "--port", String(port)], {
    stdio: "ignore",
    env: { ...process.env, ...env },
  });
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(`${base}/api/projects`);
      return { base, server };
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error("the dashboard did not start");
}

type Summary = {
  title: string;
  project: { id: string; name: string; profile?: string };
  projects: { id: string; name: string }[];
  counts: { waitingQa: number };
};

describe("a dashboard of several projects", () => {
  let root: string;
  let meadow: string;
  let harbor: string;
  let base: string;
  let server: ChildProcess;
  const get = async <T>(path: string): Promise<T> => (await fetch(base + path)).json() as Promise<T>;
  const approvals = (store: string) => join(store, "_pipeline", "approvals.json");

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "assetsmith-projects-"));
    meadow = buildStore(root, "meadow-store", ["stone", "fence", "well"]);
    harbor = buildStore(root, "harbor-store", ["buoy"]);
    const config = join(root, "dashboard.json");
    writeJson(config, {
      projects: [
        {
          id: "meadow",
          name: "Meadow",
          store: meadow,
          profile: "meadow-style",
          progress: { coverage: "_pipeline/coverage.json" },
          review: { decisions: "_pipeline/approvals.json" },
        },
        {
          id: "harbor",
          name: "Harbor",
          store: harbor,
          profile: "harbor-style",
          progress: { coverage: "_pipeline/coverage.json" },
          review: { decisions: "_pipeline/approvals.json" },
        },
      ],
    });
    ({ base, server } = await startServer([], { ASSETSMITH_DASHBOARD_CONFIG: config }));
  });

  after(() => {
    server?.kill();
    rmSync(root, { recursive: true, force: true });
  });

  test("the page links the small icon as its favicon and a web app manifest named like the dashboard", async () => {
    const html = await (await fetch(`${base}/`)).text();
    const links = [...html.matchAll(/<link rel="([\w-]+)" href="([^"]+)"/g)].map(([, rel, href]) => [rel, href]);
    assert.deepEqual(
      links.filter(([rel]) => rel !== "stylesheet"),
      [
        ["icon", "/icon-small.svg"],
        ["icon", `/${fileOf(32)}`],
        ["apple-touch-icon", `/${fileOf(180)}`],
        ["manifest", "/manifest.webmanifest"],
      ],
    );
    const favicon = await fetch(`${base}/icon-small.svg`);
    assert.equal(favicon.headers.get("content-type"), "image/svg+xml; charset=utf-8");
    assert.equal(await favicon.text(), readFileSync(SMALL, "utf8"));
    const response = await fetch(`${base}/manifest.webmanifest`);
    assert.equal(response.headers.get("content-type"), "application/manifest+json; charset=utf-8");
    const manifest = (await response.json()) as { name: string; icons: { src: string; type: string }[] };
    assert.equal(manifest.name, (await get<{ title: string }>("/api/projects")).title);
    for (const link of [`/${fileOf(32)}`, `/${fileOf(180)}`, ...manifest.icons.map((icon) => icon.src)]) {
      const icon = await fetch(base + link);
      assert.equal(icon.status, 200, link);
      assert.match(icon.headers.get("content-type") ?? "", /^image\/(png|svg\+xml)/, link);
    }
  });

  test("lists the configured projects under a generic title", async () => {
    const listed = await get<{ title: string; projects: { id: string; name: string; profile?: string }[] }>(
      "/api/projects",
    );
    assert.equal(listed.title, "assetsmith");
    assert.deepEqual(listed.projects, [
      { id: "meadow", name: "Meadow", profile: "meadow-style" },
      { id: "harbor", name: "Harbor", profile: "harbor-style" },
    ]);
  });

  test("scopes the summary and the review queue to the project in the URL", async () => {
    const first = await get<Summary>("/p/meadow/api/summary");
    const second = await get<Summary>("/p/harbor/api/summary");
    assert.equal(first.project.name, "Meadow");
    assert.equal(second.project.name, "Harbor");
    assert.equal(first.counts.waitingQa, 3);
    assert.equal(second.counts.waitingQa, 1);
    const queue = await get<{ waitingQa: { asset: string }[] }>("/p/harbor/api/review");
    assert.deepEqual(
      queue.waitingQa.map((i) => i.asset),
      ["buoy"],
    );
  });

  test("records a decision in the store of its project only", async () => {
    const res = await fetch(`${base}/p/harbor/api/decisions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ asset: "buoy", round: "r1", decision: "approve" }),
    });
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(readFileSync(approvals(harbor), "utf8")).entries.length, 1);
    assert.equal(existsSync(approvals(meadow)), false);
    assert.equal(
      (
        await fetch(`${base}/p/meadow/api/decisions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ asset: "buoy", round: "r1", decision: "approve" }),
        })
      ).status,
      409,
    );
  });

  test("serves pages and images per project and sends the old URLs to the first project", async () => {
    assert.equal((await fetch(`${base}/p/harbor/review`)).status, 200);
    assert.equal((await fetch(`${base}/p/harbor/img/buoy/concept/r1/concept.png`)).status, 200);
    assert.equal((await fetch(`${base}/p/meadow/img/buoy/concept/r1/concept.png`)).status, 404);
    const moved = await fetch(`${base}/monitor?x=1`, { redirect: "manual" });
    assert.equal(moved.status, 302);
    assert.equal(moved.headers.get("location"), "/p/meadow/monitor?x=1");
    assert.equal((await fetch(`${base}/`, { redirect: "manual" })).headers.get("location"), "/p/meadow/home");
    assert.equal((await get<Summary>("/api/summary")).project.id, "meadow");
    assert.equal((await fetch(`${base}/p/nowhere/api/summary`)).status, 404);
  });

  const chromium = findChromium();
  test("the project switcher sits in the sidebar or the app bar at every size and keeps the section", {
    skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
  }, async () => {
    const browser = await Browser.launch(chromium as string);
    const visibleSwitcher = `[...document.querySelectorAll("select[data-project]")].some((e) => { const r = e.getBoundingClientRect(); return r.width > 1 && r.height > 1 && getComputedStyle(e).display !== "none" && !e.closest("[hidden]"); })`;
    try {
      for (const viewport of VIEWPORTS) {
        await browser.viewport(viewport);
        await browser.open(`${base}/p/meadow/review/all`, "document.querySelector('.asset-card')");
        assert.ok(await browser.evaluate<boolean>(visibleSwitcher), `${viewport.name}: no visible project switcher`);
        assert.ok(
          await browser.evaluate<boolean>("document.scrollingElement.scrollWidth <= innerWidth"),
          `${viewport.name}: the page scrolls sideways`,
        );
        assert.match(await browser.evaluate<string>("document.title"), /^assetsmith · Meadow · /);
        await browser.evaluate(
          `(() => { const s = [...document.querySelectorAll("select[data-project]")].find((e) => e.getBoundingClientRect().width > 1); s.value = "harbor"; s.dispatchEvent(new Event("change", { bubbles: true })); })()`,
        );
        await browser.until(
          "location.pathname === '/p/harbor/review/all' && document.querySelector('.asset-card')",
          `${viewport.name}: the second project`,
        );
        assert.ok(
          await browser.evaluate<boolean>(
            "document.body.textContent.includes('buoy') && !document.body.textContent.includes('fence')",
          ),
          `${viewport.name}: the second project shows the first one's assets`,
        );
      }
    } finally {
      await browser.close();
    }
  });
});

describe("a dashboard configured with one store", () => {
  test("serves it as the only project, named after its title", async () => {
    const root = mkdtempSync(join(tmpdir(), "assetsmith-one-store-"));
    const store = buildStore(root, "store", ["stone"]);
    const config = join(root, "dashboard.json");
    writeJson(config, { title: "Example", progress: { coverage: "_pipeline/coverage.json" } });
    const { base, server } = await startServer(["--config", config, "--store", store]);
    try {
      const listed = (await (await fetch(`${base}/api/projects`)).json()) as {
        projects: { id: string; name: string }[];
      };
      assert.deepEqual(listed.projects, [{ id: "default", name: "Example" }]);
      const summary = (await (await fetch(`${base}/p/default/api/summary`)).json()) as Summary;
      assert.equal(summary.counts.waitingQa, 1);
    } finally {
      server.kill();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the projects config", () => {
  const outside = process.env.ASSETSMITH_STORE;
  before(() => {
    delete process.env.ASSETSMITH_STORE;
  });
  after(() => {
    if (outside !== undefined) process.env.ASSETSMITH_STORE = outside;
  });
  const write = (data: unknown) => {
    const root = mkdtempSync(join(tmpdir(), "assetsmith-config-"));
    writeJson(join(root, "dashboard.json"), data);
    return join(root, "dashboard.json");
  };

  test("refuses a projects value that is not a list of objects", () => {
    assert.throws(() => loadDashboard(write({ projects: { id: "meadow" } }), undefined), /projects must be a list/);
    assert.throws(() => loadDashboard(write({ projects: [null] }), undefined), /projects must be a list/);
    assert.throws(
      () => loadDashboard(write({ projects: [{ id: 5, store: "/s" }] }), undefined),
      /id and store as text/,
    );
    assert.throws(() => loadDashboard(write({ projects: [{ id: "a", store: 7 }] }), undefined), /id and store as text/);
    assert.throws(
      () => loadDashboard(write({ projects: [{ id: "a", store: "" }] }), undefined),
      /id and store as text/,
    );
    assert.throws(() => loadDashboard(write({ store: 5 }), undefined), /store as text/);
  });

  test("refuses --store with a projects list, and never applies ASSETSMITH_STORE to a listed project", () => {
    const config = write({ projects: [{ id: "default", store: "/stores/listed" }] });
    assert.throws(() => loadDashboard(config, "/stores/flag"), /--store/);
    process.env.ASSETSMITH_STORE = "/stores/env";
    try {
      assert.equal(loadDashboard(config, undefined).projects[0]?.store, "/stores/listed");
    } finally {
      delete process.env.ASSETSMITH_STORE;
    }
  });
});
