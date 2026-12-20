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
const MOVED: Record<string, string> = { "/home": "/start" };

type StateCounts = Record<string, number>;
type StartReport = { projects: { id: string; states: StateCounts }[] };

const shows = (selector: string, text: string) =>
  `document.querySelector(${JSON.stringify(selector)})?.textContent.includes(${JSON.stringify(text)})`;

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
      const home = mkdtempSync(join(tmpdir(), "assetsmith-shell-"));
      mkdirSync(join(home, ".config", "assetsmith"), { recursive: true });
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

    test(`the Start page counts what runs and what waits from one source at ${viewport.name} size`, async () => {
      await browser.viewport(viewport);
      await browser.open(`${busy.base}/`, "document.querySelector('.start-project [data-count]')");
      assert.equal(await browser.evaluate<string>("location.pathname"), "/p/demo/start");
      const summary = (await (await fetch(`${busy.base}/p/demo/api/summary`)).json()) as {
        counts: { states: StateCounts };
      };
      const start = (await (await fetch(`${busy.base}/p/demo/api/start`)).json()) as StartReport;
      assert.deepEqual(start.projects[0]?.states, summary.counts.states);
      assert.equal(summary.counts.states.running, 1);
      assert.equal(summary.counts.states["waiting-for-you"], 1);
      assert.equal(summary.counts.states.queued, 2);
      const shown = await browser.evaluate<StateCounts>(
        `Object.fromEntries([...document.querySelectorAll('.start-project[data-project="demo"] [data-count]')].map((el) => [el.dataset.state, Number(el.dataset.count)]))`,
      );
      for (const [state, count] of Object.entries(shown))
        assert.equal(count, summary.counts.states[state], `Start shows the ${state} count`);
      assert.equal(shown.running, 1);
      assert.equal(shown["waiting-for-you"], 1);
      const badges = await browser.evaluate<number[]>(
        `[...document.querySelectorAll('[data-waiting-count]')].filter((el) => el.getClientRects().length).map((el) => Number(el.dataset.waitingCount))`,
      );
      assert.ok(badges.length > 0, "a waiting badge is shown");
      assert.deepEqual([...new Set(badges)], [1]);
      assert.ok(await browser.evaluate<boolean>(shows(".start-intro", "game-ready 3D model")));
      assert.ok(await fitsTheWidth());
      await snapshot(viewport, "start");
    });

    test(`every page that exists today is reachable from the new navigation at ${viewport.name} size`, async () => {
      await browser.viewport(viewport);
      await browser.open(`${busy.base}/p/demo/start`, "document.querySelector('.start-project')");
      const linked = await browser.evaluate<string[]>(
        `[...document.querySelectorAll('#bar a[href], #tabs a[href], .more-menu a[href]')].map((a) => new URL(a.href).pathname)`,
      );
      for (const page of [...PRE_REDESIGN_PAGES.filter((p) => !(p in MOVED)), "/start"])
        assert.ok(linked.includes(`/p/demo${page}`), `${page} is linked from the navigation`);
      await browser.evaluate("document.querySelector('[data-action=\"machine\"]').click()");
      await browser.until("document.querySelector('.machine-panel[open], dialog.machine-panel[open]')", "the panel");
      assert.ok(
        await browser.evaluate<boolean>(
          `(() => { const dialog = document.querySelector("#machine"); const d = dialog.getBoundingClientRect(); const b = document.querySelector(".machine-body").getBoundingClientRect(); return b.top <= d.top + dialog.clientTop && b.left <= d.left + dialog.clientLeft && b.right >= d.left + dialog.clientLeft + dialog.clientWidth && b.bottom >= d.top + dialog.clientTop + dialog.clientHeight; })()`,
        ),
        "the panel's content fills it, so only a click outside closes it",
      );
      await browser.evaluate("document.querySelector('#machine').close()");
      await browser.evaluate(
        `[...document.querySelectorAll('[data-action="open-more"]')].find((b) => b.getClientRects().length).click()`,
      );
      assert.ok(
        await browser.evaluate<boolean>(
          `(() => { const dialog = document.querySelector("#more"); const d = dialog.getBoundingClientRect(); const b = document.querySelector(".more-menu").getBoundingClientRect(); return dialog.open && b.top <= d.top + dialog.clientTop && b.left <= d.left + dialog.clientLeft && b.right >= d.left + dialog.clientLeft + dialog.clientWidth && b.bottom >= d.top + dialog.clientTop + dialog.clientHeight; })()`,
        ),
        "the More sheet's content fills it too",
      );
      await browser.evaluate("document.querySelector('#more').close()");
      await browser.evaluate("document.querySelector('[data-action=\"machine\"]').click()");
      for (const part of ["Agents", "Local GPU", "Rented GPU", "Training"])
        assert.ok(await browser.evaluate<boolean>(shows(".machine-panel", part)), `the panel shows ${part}`);
      await snapshot(viewport, "machine-panel");
    });

    test(`the first-use screens say what comes next at ${viewport.name} size`, async () => {
      await browser.viewport(viewport);
      await browser.open(`${firstUse.base}/p/empty/start`, "document.querySelector('.start-project')");
      assert.ok(await browser.evaluate<boolean>(shows('.start-project[data-project="empty"]', "no assets yet")));
      assert.ok(await browser.evaluate<boolean>(shows('.start-project[data-project="empty"]', "batch add")));
      assert.ok(await browser.evaluate<boolean>(shows('.start-project[data-project="fresh"]', "nothing has run")));
      assert.ok(
        await browser.evaluate<boolean>(shows('.start-project[data-project="fresh"]', "batch run --project fresh")),
      );
      assert.ok(await browser.evaluate<boolean>(`document.querySelector('a[href="/welcome"]') !== null`));
      const between = '.start-project[data-project="between"]';
      assert.ok(
        !(await browser.evaluate<boolean>(shows(between, "nothing has run"))),
        "a queued asset that ran before",
      );
      assert.ok(await browser.evaluate<boolean>(`document.querySelector('${between} [data-state]') !== null`));
      assert.ok(await fitsTheWidth());
      await snapshot(viewport, "first-use");
    });

    test(`the machine pill and panel are right on every page at ${viewport.name} size`, async () => {
      await browser.viewport(viewport);
      await browser.open(`${busy.base}/p/demo/gallery`, "document.querySelector('.machine-pill')");
      await browser.until(
        shows(".machine-pill", "rentals on") + " || " + shows(".machine-pill", "1 running"),
        "the pill",
      );
      if (viewport.width > 1100) assert.ok(await browser.evaluate<boolean>(shows(".machine-pill", "rentals on")));
      await browser.evaluate("document.querySelector('[data-action=\"machine\"]').click()");
      await browser.until(shows(".machine-panel", "On."), "the rented GPU shown as on");
    });

    test(`the waiting count opens the Waiting block in view at ${viewport.name} size`, async () => {
      await browser.viewport(viewport);
      await browser.open(`${busy.base}/p/demo/gallery`, "document.querySelector('[data-waiting-count]')");
      await browser.evaluate(
        `[...document.querySelectorAll('[data-waiting-count]')].find((el) => el.getClientRects().length).click()`,
      );
      await browser.until("document.querySelector('#waiting')", "the Waiting block");
      await browser.until(
        "(() => { const r = document.querySelector('#waiting').getBoundingClientRect(); return r.top >= 0 && r.top < innerHeight / 2; })()",
        "the Waiting block in view",
      );
    });

    test(`every state chip uses its state's token at ${viewport.name} size`, async () => {
      await browser.viewport(viewport);
      for (const page of ["/start", "/runs", "/workflow"]) {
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

  test("Settings lists the label defaults D1 to D4, each marked revisable", async () => {
    await browser.viewport(SIZES[0] as Viewport);
    await browser.open(`${busy.base}/p/demo/settings`, "document.querySelector('.decisions')");
    const shown = await browser.evaluate<string[]>(
      `[...document.querySelectorAll('.decisions li')].map((li) => li.textContent.replace(/\\s+/g, " ").trim())`,
    );
    assert.deepEqual(
      shown.map((text) => text.slice(0, 2)),
      ["D1", "D2", "D3", "D4"],
    );
    assert.ok(shown.every((text) => text.includes("revisable")));
  });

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
