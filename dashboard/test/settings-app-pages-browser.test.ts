import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { makeWorld } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();

const writeJson = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

const SECRET = "fixture-secret-for-app-settings";
const PAGE =
  "document.querySelector('.pf-page') && !document.querySelector('.pf-doors pre')?.textContent.startsWith('Loading')";

const PAGES = [
  {
    path: "/settings/projects",
    label: "Projects and storage",
    api: /GET {2}\/p\/orchard\/api\/projects/,
    cli: /thurcast project create/,
  },
  {
    path: "/settings/agents",
    label: "Agents and access",
    api: /POST \/p\/orchard\/api\/settings\/fleet/,
    cli: /thurcast settings get/,
  },
  {
    path: "/settings/style",
    label: "Style",
    api: /POST \/p\/orchard\/api\/palette\/proposals/,
    cli: /thurcast profiles/,
  },
];

describe("the Projects, Agents and access, and Style settings pages, in a browser", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let root: string;
  let config: string;
  let server: ChildProcess;
  let base: string;
  let browser: Browser;

  const door = async (tab: string) => {
    await browser.evaluate(
      `[...document.querySelectorAll('.pf-doors [data-action="capability-door"]')].find((b) => b.textContent.trim() === ${JSON.stringify(tab)}).click()`,
    );
    return browser.evaluate<string>(`document.querySelector('.pf-doors pre').textContent`);
  };

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "thurcast-app-settings-"));
    config = join(root, "config", "dashboard.json");
    writeFileSync(join(root, "secret"), `${SECRET}\n`);
    writeJson(config, {
      title: "Fixture",
      projects: [
        {
          id: "orchard",
          name: "Orchard",
          store: makeWorld().store,
          palette: {
            colours: [{ role: "Base", name: "ink black", hex: "#0b0a0d" }],
            accents: [
              { name: "signal orange", hex: "#ff5a1f" },
              { name: "leaf green", hex: "#7cff3a" },
            ],
            assign: "crc32",
            proposals: "_pipeline/palette-proposals.json",
          },
        },
        { id: "meadow", name: "Meadow", store: makeWorld().store },
      ],
      fleet: { command: ["true"], access: { secret_file: join(root, "secret") }, actions_per_minute: 1000 },
    });
    ({ server, base } = await startDashboard(["--config", config], {
      env: { PATH: process.env.PATH ?? "", XDG_STATE_HOME: join(root, "state") },
    }));
    browser = await Browser.launch(chromium as string);
    await browser.viewport(VIEWPORTS.find((v) => v.name === "desktop") as Viewport);
  });

  after(async () => {
    await browser?.close();
    server?.kill();
    rmSync(root, { recursive: true, force: true });
  });

  for (const page of PAGES)
    test(`${page.path} opens its own page with its file, command and route`, async () => {
      await browser.open(`${base}/p/orchard${page.path}`, PAGE);
      const shown = await browser.evaluate<{ title: string; current: string; heading: string; writes: string }>(`({
        writes: document.querySelector('.pf-writes')?.textContent ?? '',
        title: document.title,
        current: document.querySelector('.settings-nav [aria-current="page"]')?.getAttribute('href') ?? '',
        heading: document.querySelector('.pf-page h2')?.textContent ?? '',
      })`);
      assert.match(shown.title, new RegExp(`^${page.label} · `));
      assert.equal(shown.current, `/p/orchard${page.path}`);
      assert.equal(shown.heading, page.label);
      if (page.path === "/settings/agents") assert.match(shown.writes, /^writes /);
      assert.match(await door("CLI"), page.cli);
      assert.match(await door("API"), page.api);
    });

  test("the section list keeps this project's pages apart from those of all projects", async () => {
    await browser.open(`${base}/p/orchard/settings/projects`, PAGE);
    const groups = await browser.evaluate<Record<string, string[]>>(
      `Object.fromEntries([...document.querySelectorAll('.settings-nav [data-scope]')].map((g) => [g.dataset.scope, [...g.querySelectorAll('a')].map((a) => a.getAttribute('href'))]))`,
    );
    assert.ok(groups.project?.includes("/p/orchard/settings/style"), JSON.stringify(groups));
    assert.ok(groups.app?.includes("/p/orchard/settings/projects"), JSON.stringify(groups));
    assert.ok(groups.app?.includes("/p/orchard/settings/agents"), JSON.stringify(groups));
  });

  test("Projects lists every project and creates one through the setup wizard", async () => {
    await browser.open(`${base}/p/orchard/settings/projects`, PAGE);
    const shown = await browser.evaluate<{ rows: string[]; create: string }>(`({
      rows: [...document.querySelectorAll('.project-row b')].map((b) => b.textContent.trim()),
      create: document.querySelector('a[data-wizard]')?.getAttribute('href') ?? '',
    })`);
    assert.deepEqual(shown.rows, ["Orchard", "Meadow"]);
    assert.equal(shown.create, "/welcome");
  });

  test("a switch changed on Agents and access writes the config after backing it up", async () => {
    await browser.open(`${base}/p/orchard/settings/agents`, PAGE);
    await browser.evaluate(`sessionStorage.setItem("thurcast-fleet-secret", ${JSON.stringify(SECRET)})`);
    await browser.evaluate(
      `document.querySelector('.pf-row[data-switch="terminal_view"] [data-action="settings-fleet"][data-value="true"]').click()`,
    );
    await browser.until(`document.querySelector("dialog.fleet-dialog[open]")`, "the confirmation");
    await browser.evaluate(`document.querySelector('dialog.fleet-dialog[open] [value="ok"]').click()`);
    await browser.until(
      `document.querySelector('.pf-row[data-switch="terminal_view"] [data-value="true"][aria-pressed="true"]')`,
      "the switch to show on",
    );
    const written = JSON.parse(readFileSync(config, "utf8")) as { fleet: { terminal_view?: boolean } };
    assert.equal(written.fleet.terminal_view, true);
    const backups = readdirSync(join(root, "state", "config", "config-backups"));
    assert.equal(backups.length, 1);
    const backedUp = JSON.parse(
      readFileSync(join(root, "state", "config", "config-backups", backups[0] as string), "utf8"),
    );
    assert.equal(backedUp.fleet.terminal_view, undefined);
  });

  test("a switch is refused, and nothing is written, when a project keeps its own fleet block", async () => {
    const own = join(root, "own", "dashboard.json");
    writeJson(own, {
      projects: [
        {
          id: "grove",
          store: makeWorld().store,
          fleet: { command: ["true"], access: { secret_file: join(root, "secret") } },
        },
      ],
    });
    const before = readFileSync(own, "utf8");
    const started = await startDashboard(["--config", own], {
      env: { PATH: process.env.PATH ?? "", XDG_STATE_HOME: join(root, "own-state") },
    });
    try {
      const res = await fetch(`${started.base}/p/grove/api/settings/fleet`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-thurcast-fleet": "1",
          "x-thurcast-secret": SECRET,
          origin: started.base,
        },
        body: JSON.stringify({ name: "terminal_view", on: true }),
      });
      assert.equal(res.status, 409, await res.text());
      assert.equal(readFileSync(own, "utf8"), before);
    } finally {
      started.server.kill();
    }
  });

  test("an agent may not change a switch, even with the dashboard secret", async () => {
    const before = readFileSync(config, "utf8");
    const agents: Record<string, string>[] = [{ "x-thurcast-task": "fixture-task", origin: base }, {}];
    for (const agent of agents) {
      const res = await fetch(`${base}/p/orchard/api/settings/fleet`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-thurcast-fleet": "1", "x-thurcast-secret": SECRET, ...agent },
        body: JSON.stringify({ name: "terminal_input", on: true }),
      });
      assert.equal(res.status, 403, await res.text());
    }
    assert.equal(readFileSync(config, "utf8"), before);
  });

  test("Style holds the palette and its proposals, and the Overview no longer does", async () => {
    await browser.open(`${base}/p/orchard/settings/style`, `document.querySelector('.swatch')`);
    assert.ok(await browser.evaluate<boolean>(`Boolean(document.querySelector('.pf-page .accents'))`));
    await browser.open(`${base}/p/orchard/activity#gpu`, `document.querySelector('.cards')`);
    assert.equal(await browser.evaluate<boolean>(`Boolean(document.querySelector('.swatch'))`), false);
  });
});
