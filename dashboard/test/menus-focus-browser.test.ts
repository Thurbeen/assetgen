import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { scratchFolder } from "../../core/test/mesh/shapes.ts";
import { fakeKeychain } from "../../core/test/rental/support.ts";
import { addBatch, batch, cli, makeWorld, stage, tempDir } from "../../core/test/runner/support.ts";
import { Browser, findChromium, markedPng, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const SECRET = "fixture-secret-for-the-menus";
const viewport = (name: string) => VIEWPORTS.find((v) => v.name === name) as Viewport;

const writeJson = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

describe("pop-up menus close and the focus stays where the person works", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let base: string;
  let server: ChildProcess;
  const cleanups: (() => void)[] = [];

  before(async () => {
    const root = tempDir("dashboard-menus");
    const world = makeWorld();
    const front = join(scratchFolder(), "front.png");
    writeFileSync(front, markedPng(48, 48));
    const assets = ["lantern-a", "crate-b", "stool-c"].map((id) => ({
      id,
      kind: "prop",
      params: { concept: { copies: { "concept.png": front } } },
    }));
    const stages = [stage("concept", { gate: "owner" }), stage("shape", { needs: ["concept"] })];
    assert.equal(addBatch(world, batch(world, "props-1", assets, stages)).code, 0);
    assert.equal(cli(world, "run").code, 0);
    writeJson(join(world.store, "_pipeline", "settings.json"), {
      version: 3,
      rentals: {
        ceiling: 50,
        accounts: [
          { id: "first", provider: "runpod", label: "First", enabled: true },
          { id: "second", provider: "runpod", label: "Second", enabled: true },
          { id: "third", provider: "runpod", label: "Third", enabled: true },
        ],
        order: ["first", "second", "third"],
      },
    });
    writeFileSync(join(root, "secret"), `${SECRET}\n`);
    const config = join(root, "dashboard.json");
    writeJson(config, {
      projects: [
        { id: "demo", name: "Demo", store: world.store },
        { id: "quiet", name: "Quiet", store: makeWorld().store },
      ],
      fleet: { command: ["true"], access: { secret_file: join(root, "secret") }, actions_per_minute: 1000 },
    });
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "", XDG_STATE_HOME: join(root, "state") };
    fakeKeychain({ after: (cleanup) => cleanups.push(cleanup) }, env);
    ({ server, base } = await startDashboard(["--config", config], { env }));
    browser = await Browser.launch(chromium as string);
    await browser.viewport(viewport("desktop"));
    await browser.open(`${base}/p/demo/settings/rental`, "document.body");
    await browser.evaluate(`sessionStorage.setItem("thurcast-fleet-secret", ${JSON.stringify(SECRET)})`);
  });

  after(async () => {
    await browser?.close();
    server?.kill();
    for (const cleanup of cleanups) cleanup();
  });

  const settle = () =>
    browser.evaluate(`new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))`);

  for (const [page, menu] of [
    ["settings/pipeline", ".pl-row details.row-menu"],
    ["settings/rental", '[data-account="second"] details.row-menu'],
  ] as const)
    test(`the row menu on ${page} closes on Escape, back on its button, and on a click outside`, async () => {
      await browser.viewport(viewport("desktop"));
      await browser.open(`${base}/p/demo/${page}`, `document.querySelector(${JSON.stringify(menu)})`);
      await browser.evaluate(`document.querySelector(${JSON.stringify(`${menu} > summary`)}).focus()`);
      await browser.key("Enter");
      await browser.until(`document.querySelector(${JSON.stringify(menu)}).open`, "the menu to open");
      await browser.evaluate(`document.querySelector(${JSON.stringify(`${menu} .row-menu-list button`)}).focus()`);
      await browser.key("Escape");
      await browser.until(`!document.querySelector(${JSON.stringify(menu)}).open`, "Escape to close the menu");
      assert.equal(
        await browser.evaluate<boolean>(
          `document.activeElement === document.querySelector(${JSON.stringify(`${menu} > summary`)})`,
        ),
        true,
        "the focus goes back to the menu's button",
      );
      await browser.evaluate(`document.querySelector(${JSON.stringify(menu)}).open = true`);
      await browser.evaluate(`document.querySelector('.settings-content h2').click()`);
      await browser.until(`!document.querySelector(${JSON.stringify(menu)}).open`, "a click outside to close the menu");
    });

  test("the open phone project sheet leaves the machine dot in sight", async () => {
    await browser.viewport(viewport("phone-360"));
    await browser.open(`${base}/p/demo/pipeline`, "document.querySelector('#bar .switcher summary')");
    await browser.evaluate(`document.querySelector('#bar .switcher summary').click()`);
    await browser.until(`document.querySelector('#bar .switcher[open] .switcher-list a')`, "the sheet");
    const dot = await browser.evaluate<string>(`(() => {
      const r = document.querySelector('.machine-pulse i').getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return hit?.closest('.machine-pulse') ? "seen" : hit?.outerHTML.slice(0, 80) ?? "nothing";
    })()`);
    assert.equal(dot, "seen");
    await browser.key("Escape");
  });

  test("the top bar sticks to the top of a long page scrolled down", async () => {
    await browser.viewport(viewport("desktop"));
    await browser.open(`${base}/p/demo/settings/pipeline`, "document.querySelector('#bar .switcher')");
    await browser.evaluate(`document.querySelector('#main').style.minHeight = '3000px'`);
    await browser.evaluate(`scrollTo(0, 1200)`);
    await settle();
    const bar = await browser.evaluate<{ top: number; height: number; scrolled: number }>(`(() => {
      const r = document.querySelector('#bar').getBoundingClientRect();
      return { top: Math.round(r.top), height: Math.round(r.height), scrolled: scrollY };
    })()`);
    assert.ok(bar.scrolled >= 1000, `the page scrolled ${bar.scrolled}px`);
    assert.equal(bar.top, 0, "the top bar stays at the top");
    assert.ok(bar.height > 40);
  });

  test("Show more on Capabilities puts the focus on the first row it shows", async () => {
    await browser.viewport(viewport("desktop"));
    await browser.open(`${base}/p/demo/capabilities`, "document.querySelector('[data-action=\"capability-more\"]')");
    await browser.evaluate(`(() => {
      const more = document.querySelector('[data-action="capability-more"]');
      more.closest('details').open = true;
      window.hiddenBefore = [...more.closest('details').querySelectorAll('.cap-row[hidden]')].map((r) => r.dataset.capability);
      more.focus();
      more.click();
    })()`);
    await settle();
    const focus = await browser.evaluate<{ row: string | undefined; first: string }>(
      `({ row: document.activeElement?.closest('.cap-row')?.dataset.capability, first: window.hiddenBefore[0] })`,
    );
    assert.ok(focus.first, "the area had hidden rows");
    assert.equal(focus.row, focus.first);
  });

  for (const [item, order] of [
    ["Ask earlier", ["second", "first", "third"]],
    ["Ask later", ["first", "second", "third"]],
  ] as const)
    test(`${item} on GPU rental leaves the focus on the account that moved`, async () => {
      await browser.viewport(viewport("desktop"));
      await browser.open(`${base}/p/demo/settings/rental`, `document.querySelector('[data-account="second"]')`);
      await browser.evaluate(`(() => {
        const menu = document.querySelector('[data-account="second"] details.row-menu');
        menu.open = true;
        const button = [...menu.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(item)});
        button.focus();
        button.click();
      })()`);
      await browser.until(
        `[...document.querySelectorAll('[data-account]')].map((a) => a.dataset.account).join() === ${JSON.stringify(order.join())}`,
        "the new order",
      );
      await browser.until(
        `!document.querySelector('.rental-page')?.closest('[aria-busy="true"]')`,
        "the page to settle",
      );
      for (let frame = 0; frame < 20; frame++) await settle();
      assert.equal(
        await browser.evaluate<string | undefined>(
          `document.activeElement?.closest('[data-account]')?.dataset.account`,
        ),
        "second",
      );
    });

  test("the Activity filters are one segmented control", async () => {
    await browser.viewport(viewport("desktop"));
    await browser.open(`${base}/p/demo/activity`, "document.querySelector('[data-action=\"run-filter\"]')");
    const shown = await browser.evaluate<{ group: string; buttons: number; chips: number }>(`(() => {
      const group = document.querySelector('[data-action="run-filter"]').parentElement;
      return { group: group.className, buttons: group.querySelectorAll('button').length, chips: group.querySelectorAll('.chip').length };
    })()`);
    assert.match(shown.group, /\bsegmented\b/);
    assert.equal(shown.chips, 0);
    await browser.evaluate(`[...document.querySelectorAll('[data-action="run-filter"]')].at(-1).click()`);
    await browser.until(
      `[...document.querySelectorAll('[data-action="run-filter"]')].at(-1).getAttribute('aria-pressed') === 'true'`,
      "the last filter pressed",
    );
  });
});
