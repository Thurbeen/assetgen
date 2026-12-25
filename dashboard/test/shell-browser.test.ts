import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { addBatch, batch, cli, leaveARunningJob, makeWorld, stage, tempDir } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const SIZES = VIEWPORTS.filter((v) => v.name === "desktop" || v.name === "phone-390");
const STATES = ["queued", "running", "waiting-for-you", "blocked", "done", "failed"];
const STAGE_NAMES = ["Previews", "Gate 1", "Batch A", "Cutout", "Gate 2", "Batch B", "Finish"];
const PRE_REDESIGN_PAGES = [
  "/home",
  "/overview",
  "/monitor",
  "/monitor/qa",
  "/review",
  "/review/waiting",
  "/review/approved",
  "/review/all",
  "/gallery",
  "/fleet",
  "/runs",
  "/workflow",
  "/settings",
];
const MOVED: Record<string, string> = {
  "/home": "/pipeline",
  "/overview": "/activity?tab=machine#gpu",
  "/monitor": "/activity?tab=machine#gpu",
  "/monitor/qa": "/activity?tab=qa",
  "/review/waiting": "/assets?filter=waiting",
  "/review/approved": "/assets?filter=approved",
  "/review/all": "/assets?filter=all",
  "/gallery": "/assets",
  "/fleet": "/agents",
  "/capabilities": "/agents?tab=capabilities",
  "/runs": "/activity#runs",
  "/workflow": "/pipeline",
};
const PLACES = ["/ideas", "/pipeline", "/review", "/assets", "/agents", "/activity", "/settings"];

type StateCounts = Record<string, number>;
type StartReport = { projects: { id: string; states: StateCounts }[] };

const shows = (selector: string, text: string) =>
  `document.querySelector(${JSON.stringify(selector)})?.textContent.includes(${JSON.stringify(text)})`;
const pulseSays = (text: string) =>
  `document.querySelector("#side .machine-pulse")?.getAttribute("aria-label").includes(${JSON.stringify(text)})`;

function busyProject() {
  const world = makeWorld();
  const gated = [stage("preview", { gate: "owner" }), stage("concept", { needs: ["preview"] })];
  assert.equal(addBatch(world, batch(world, "picks", ["drum"], gated)).code, 0);
  assert.equal(cli(world, "run").code, 0);
  const slow = [stage("preview", { params: { sleep_ms: 60_000 } })];
  assert.equal(addBatch(world, batch(world, "drafts", ["anvil", "bucket", "crate"], slow)).code, 0);
  return world;
}

function emptyFleet() {
  const command = join(tempDir("dashboard-shell-fleet"), "fleet");
  writeFileSync(command, "#!/bin/sh\necho '[]'\n");
  chmodSync(command, 0o755);
  return { command: [command] };
}

function configWith(projects: { id: string; name: string; store: string; fleet?: unknown }[]) {
  const file = join(tempDir("dashboard-shell"), "dashboard.json");
  writeFileSync(file, JSON.stringify({ projects }));
  return file;
}

describe("the shell, its navigation and its states", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let busy: { server: ChildProcess; base: string };
  let firstUse: { server: ChildProcess; base: string };

  const snapshot = async (viewport: Viewport, name: string) => {
    const folder = process.env.SHELL_SCREENSHOTS;
    if (!folder) return;
    const { data } = (await browser.send("Page.captureScreenshot", { format: "png" })) as { data: string };
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${viewport.name}-${name}.png`), Buffer.from(data, "base64"));
  };
  const fitsTheWidth = () => browser.evaluate<boolean>("document.scrollingElement.scrollWidth <= window.innerWidth");

  before(async () => {
    const world = busyProject();
    await leaveARunningJob(world);
    writeFileSync(
      join(world.store, "_pipeline", "settings.json"),
      JSON.stringify({ version: 2, rentals: { enabled: true } }),
    );
    busy = await startDashboard([
      "--config",
      configWith([{ id: "demo", name: "Demo", store: world.store, fleet: emptyFleet() }]),
    ]);

    const empty = makeWorld();
    const fresh = makeWorld();
    assert.equal(addBatch(fresh, batch(fresh, "first", ["bench", "lamp_post"], [stage("preview")])).code, 0);
    const between = makeWorld();
    assert.equal(addBatch(between, batch(between, "drafts", ["bench"], [stage("preview")])).code, 0);
    assert.equal(cli(between, "run").code, 0);
    assert.equal(addBatch(between, batch(between, "again", ["bench"], [stage("preview")])).code, 0);
    firstUse = await startDashboard([
      "--config",
      configWith([
        { id: "fresh", name: "Fresh", store: fresh.store },
        { id: "empty", name: "Empty", store: empty.store },
        { id: "between", name: "Between", store: between.store },
      ]),
    ]);
    browser = await Browser.launch(chromium as string);
  });

  after(async () => {
    await browser?.close();
    busy?.server.kill();
    firstUse?.server.kill();
  });

  for (const viewport of SIZES) {
    test(`with no config the app opens on the first-use screen at ${viewport.name} size`, async () => {
      const home = mkdtempSync(join(tmpdir(), "thurcast-shell-"));
      mkdirSync(join(home, ".config", "thurcast"), { recursive: true });
      const { server, base } = await startDashboard([], { env: { HOME: home, PATH: process.env.PATH } });
      try {
        await browser.viewport(viewport);
        await browser.open(`${base}/`, "document.querySelector('.welcome-intro')");
        assert.equal(await browser.evaluate<string>("location.pathname"), "/welcome");
        assert.ok(await browser.evaluate<boolean>(shows(".welcome-intro h1", "game-ready 3D models")));
        for (const name of STAGE_NAMES)
          assert.ok(await browser.evaluate<boolean>(shows(".welcome-intro", name)), `the intro names ${name}`);
        assert.ok(await browser.evaluate<boolean>("document.querySelector('#wizard') !== null"), "the wizard follows");
        assert.ok(await fitsTheWidth());
        await snapshot(viewport, "welcome");
      } finally {
        server.kill("SIGKILL");
        rmSync(home, { recursive: true, force: true });
      }
    });

    test(`the root opens Pipeline and the Review badge counts what waits at ${viewport.name} size`, async () => {
      await browser.viewport(viewport);
      await browser.open(`${busy.base}/`, "document.querySelector('#side [data-entry=\"Review\"] .count')");
      assert.equal(await browser.evaluate<string>("location.pathname"), "/p/demo/pipeline");
      const summary = (await (await fetch(`${busy.base}/p/demo/api/summary`)).json()) as {
        counts: { states: StateCounts; review: number };
      };
      const start = (await (await fetch(`${busy.base}/p/demo/api/start`)).json()) as StartReport;
      assert.deepEqual(start.projects[0]?.states, summary.counts.states);
      assert.equal(summary.counts.states.running, 1);
      assert.equal(summary.counts.states["waiting-for-you"], 1);
      assert.equal(summary.counts.review, 1);
      assert.equal(
        await browser.evaluate<string>(`document.querySelector('#side [data-entry="Review"] .count').textContent`),
        "1",
      );
      assert.ok(await fitsTheWidth());
      await snapshot(viewport, "pipeline");
    });

    test(`the menu reaches the seven places and shows the machine at ${viewport.name} size`, async () => {
      await browser.viewport(viewport);
      await browser.open(`${busy.base}/p/demo/pipeline`, "document.querySelector('#side .side-nav a')");
      const linked = await browser.evaluate<string[]>(
        `[...document.querySelectorAll('#side .side-nav a[href]')].map((a) => new URL(a.href).pathname)`,
      );
      assert.deepEqual(
        linked,
        PLACES.map((place) => `/p/demo${place}`),
      );
      for (const part of ["GPU", "rental", "runner"])
        assert.ok(await browser.evaluate<boolean>(pulseSays(part)), `the machine pulse names ${part}`);
      await snapshot(viewport, "menu");
    });

    test(`the first-use screens say what comes next at ${viewport.name} size`, async () => {
      await browser.viewport(viewport);
      const firstUseText = async (id: string) => {
        await browser.open(`${firstUse.base}/p/${id}/pipeline`, "document.querySelector('.first-use')");
        return browser.evaluate<string>("document.querySelector('.first-use').textContent");
      };
      const empty = await firstUseText("empty");
      assert.match(empty, /no assets yet/);
      assert.match(empty, /Start on Ideas/);
      assert.match(empty, /batch add/);
      const fresh = await firstUseText("fresh");
      assert.match(fresh, /nothing has run/);
      assert.match(fresh, /batch run --project fresh/);
      await browser.open(`${firstUse.base}/p/between/pipeline`, "document.querySelector('.pipeline-lower')");
      const shown = await browser.evaluate<boolean>("document.querySelector('.first-use') !== null");
      assert.equal(shown, false, "a queued asset that ran before");
      assert.ok(await fitsTheWidth());
      await snapshot(viewport, "first-use");
    });

    test(`the machine pulse counts the runner's jobs and says rentals are on at ${viewport.name} size`, async () => {
      await browser.viewport(viewport);
      await browser.open(`${busy.base}/p/demo/assets`, "document.querySelector('.machine-pulse')");
      await browser.until(pulseSays("runner 1 running"), "the runner's count");
      assert.ok(await browser.evaluate<boolean>(pulseSays("rental on")));
    });

    test(`the Review badge opens the inbox at ${viewport.name} size`, async () => {
      await browser.viewport(viewport);
      await browser.open(`${busy.base}/p/demo/assets`, "document.querySelector('#side [data-entry=\"Review\"]')");
      await browser.evaluate(`document.querySelector('#side [data-entry="Review"]').click()`);
      await browser.until(
        "location.pathname === '/p/demo/review' && document.querySelector('.inbox-item[data-asset=\"drum\"]')",
        "the inbox",
      );
    });

    test(`every state chip uses its state's token at ${viewport.name} size`, async () => {
      await browser.viewport(viewport);
      for (const page of ["/activity", "/pipeline"]) {
        await browser.open(`${busy.base}/p/demo${page}`, "document.querySelector('[data-state]')");
        const wrong = await browser.evaluate<string[]>(`(() => {
          const probe = document.createElement("span");
          document.body.append(probe);
          const token = (state, part) => { probe.style.color = "var(--state-" + state + "-" + part + ")"; return getComputedStyle(probe).color; };
          const out = [...document.querySelectorAll(".state-chip[data-state]")].filter((el) => {
            const state = el.dataset.state;
            return getComputedStyle(el).color !== token(state, "ink");
          }).map((el) => el.dataset.state + ": " + el.outerHTML.slice(0, 80));
          probe.remove();
          return out;
        })()`);
        assert.deepEqual(wrong, [], `${page}: every chip takes its colour from its state's token`);
        const counts = await browser.evaluate<string[]>(`(() => {
          const probe = document.createElement("span");
          document.body.append(probe);
          probe.style.color = "var(--state-waiting-for-you-fill)";
          const fill = getComputedStyle(probe).color;
          probe.remove();
          return [...document.querySelectorAll("[data-waiting-count] .count, .count.s-waiting-for-you")]
            .filter((el) => getComputedStyle(el).backgroundColor !== fill)
            .map((el) => el.outerHTML.slice(0, 80));
        })()`);
        assert.deepEqual(counts, [], `${page}: every waiting count takes the waiting token`);
        const unknown = await browser.evaluate<string[]>(
          `[...document.querySelectorAll(".state-chip[data-state]")].map((el) => el.dataset.state).filter((s) => !${JSON.stringify(STATES)}.includes(s))`,
        );
        assert.deepEqual(unknown, []);
      }
    });
  }

  test("every pre-redesign route answers 200 or redirects to its new place", async () => {
    for (const page of PRE_REDESIGN_PAGES) {
      for (const path of [page, `/p/demo${page}`]) {
        const response = await fetch(`${busy.base}${path}`, { redirect: "manual" });
        if (response.status === 200) continue;
        assert.equal(response.status, 302, `${path} answers ${response.status}`);
        const target = response.headers.get("location") as string;
        assert.equal(target, `/p/demo${MOVED[page] ?? page}`, `${path} redirects to its new place`);
        assert.equal((await fetch(`${busy.base}${target}`)).status, 200, `${target} answers`);
      }
    }
    assert.equal((await fetch(`${busy.base}/welcome`)).status, 200);
  });
});
