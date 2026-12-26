import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { keepVersion } from "../../core/src/current-version.ts";
import { DOCUMENT, documentOf, SECRET, withAPerson } from "./asset-current-support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { type Side, snapshot } from "./command-support.ts";
import { startDashboard } from "./dashboard-server.ts";
import { storeOfVersions } from "./version-store.ts";

const chromium = findChromium();
const viewportOf = (name: string) => VIEWPORTS.find((v) => v.name === name) as Viewport;
const LAPTOP = viewportOf("laptop");
const PHONE = viewportOf("phone-390");
const LIVE_UPDATE_MS = 20_000;

const SHOWN = `document.querySelector('.version-entry a[aria-current="true"] b')?.textContent`;
const CURRENT = `document.querySelector('.version-entry.is-current b')?.textContent`;
const NOW = "document.querySelector('.version-now')?.textContent";
const TOLD = "document.querySelector('.version-told')";
const SAID = `(${TOLD}?.textContent ?? '').replace(/\\s+/g, ' ').trim()`;
const CONTROLS = `[...document.querySelectorAll('[data-make-current="ask"]')].filter((e) => e.getBoundingClientRect().width > 1)`;
const button = (name: string) =>
  `[...${TOLD}?.querySelectorAll('button') ?? []].find((e) => e.textContent === '${name}')`;
const CORAL_IN_ROW = `(() => {
  const probe = document.createElement('i');
  probe.style.color = 'var(--coral)';
  document.body.append(probe);
  const tone = getComputedStyle(probe).color;
  probe.remove();
  return [...document.querySelectorAll('.version-row *')].filter((e) => [getComputedStyle(e).backgroundColor, getComputedStyle(e).borderTopColor].includes(tone)).length;
})()`;

describe("Assets: make an older version current from the page", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let at: Side;
  let browser: Browser;
  let dashboard: { server: ChildProcess; base: string };
  let assets: string;

  const open = async (viewport: Viewport, query: string, ready: string) => {
    await browser.viewport(viewport);
    await browser.open(`${assets}?${query}`, ready);
  };
  const isShown = (version: number) =>
    `${SHOWN} === 'Version ${version}' && !document.querySelector('.asset-view [role="status"]')?.textContent.startsWith('Loading')`;
  const press = async (name: string) => {
    await browser.until(button(name), name);
    await browser.evaluate(`${button(name)}.click()`);
  };
  const ask = async (version: number, viewport = LAPTOP) => {
    await open(viewport, `type=2d&asset=lantern&version=${version}`, `${isShown(version)} && ${CONTROLS}.length`);
    await browser.evaluate(`${CONTROLS}[0].click()`);
    await browser.until(TOLD, "the words before");
  };
  const keep = (version: number, asset = "lantern") =>
    keepVersion(at.world.store, asset, { version, kept_by: "owner", session: "lamp-chat", was: 5 });

  before(async () => {
    at = withAPerson(await storeOfVersions());
    dashboard = await startDashboard(["--config", at.config], { env: at.world.env });
    assets = `${dashboard.base}/p/demo/assets`;
    browser = await Browser.launch(chromium as string);
    await browser.open(assets, "document.querySelector('.asset-tile')");
    await browser.evaluate(`localStorage.setItem('thurcast-fleet-secret', ${JSON.stringify(SECRET)})`);
  });

  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  beforeEach(() => rmSync(join(at.world.store, DOCUMENT), { force: true }));

  test("the control is there for an older version with a result, and nowhere else", async () => {
    for (const viewport of [LAPTOP, PHONE])
      for (const [version, count] of [
        [3, 1],
        [4, 0],
        [5, 0],
      ] as const) {
        await open(viewport, `type=2d&asset=lantern&version=${version}`, isShown(version));
        const controls = await browser.evaluate<string[]>(`${CONTROLS}.map((e) => e.textContent.trim())`);
        assert.deepEqual(
          controls,
          Array(count).fill("Make Version 3 current…"),
          `${viewport.name}, Version ${version}`,
        );
      }
  });

  for (const viewport of [LAPTOP, PHONE])
    test(`it says what will change, changes only the current version, and Undo puts it back, at ${viewport.name}`, async () => {
      const before = snapshot(at.world.store);
      await ask(3, viewport);
      const words = await browser.evaluate<string>(SAID);
      assert.match(words, /^Make Version 3 the current version of lantern\?/);
      assert.match(words, /Versions 4 and 5 stay on the line, with their files\./);
      assert.match(words, /Nothing is approved, nothing is deleted, nothing runs, nothing is spent\./);
      assert.equal(await browser.evaluate(CORAL_IN_ROW), 0);
      assert.equal(await browser.evaluate("document.documentElement.scrollWidth > innerWidth"), false);
      assert.equal(existsSync(join(at.world.store, DOCUMENT)), false);

      await press("Make Version 3 current");
      await browser.until(`${CURRENT} === 'Version 3'`, "the ring on Version 3");
      assert.equal(await browser.evaluate(NOW), "Version 3 of 5 · current, kept by you");
      const done = await browser.evaluate<string>(SAID);
      assert.match(
        done,
        /^Version 3 is the current version, kept by you on \d+ \w+\. Versions 4 and 5 are newer and stay here\. Version 3 is checked, not approved/,
      );
      assert.equal(await browser.evaluate("document.querySelectorAll('.version-entry').length"), 5);
      assert.equal(
        await browser.evaluate("document.querySelector('.version-entry.is-current .version-state').textContent"),
        "checked",
      );
      const { version, was, kept_by } = documentOf(at).assets.lantern ?? {};
      assert.deepEqual([version, was, kept_by], [3, 5, "owner"]);
      const after = snapshot(at.world.store);
      const changed = Object.keys({ ...before, ...after }).filter((file) => before[file] !== after[file]);
      assert.deepEqual(
        changed.filter((file) => !/^_pipeline\/(current\.json|events\.jsonl)$/.test(file)),
        [],
      );

      await press("Undo");
      await browser.until(`${CURRENT} === 'Version 5'`, "the ring on Version 5 again");
      assert.deepEqual(documentOf(at).assets, {});
    });

  test("Undo goes back to the version that was kept before, and following the newest is offered after a reload", async () => {
    keep(1);
    await ask(3);
    await press("Make Version 3 current");
    await browser.until(`${CURRENT} === 'Version 3'`, "Version 3 is current");
    await press("Undo");
    await browser.until(`${CURRENT} === 'Version 1'`, "Version 1 is current again");
    assert.equal(documentOf(at).assets.lantern?.version, 1);

    await open(LAPTOP, "type=2d&asset=lantern&version=1", `${isShown(1)} && ${TOLD}`);
    assert.equal(await browser.evaluate(`Boolean(${button("Undo")})`), false);
    await press("Follow the newest again");
    await browser.until(`${CURRENT} === 'Version 5'`, "the newest is current");
    assert.deepEqual(documentOf(at).assets, {});
  });

  test("Cancel and Escape close the words, change nothing, and leave the asset open", async () => {
    for (const leave of [() => press("Cancel"), () => browser.key("Escape")]) {
      await ask(3);
      await leave();
      await browser.until(`!${TOLD}`, "the words to close");
      assert.equal(await browser.evaluate(SHOWN), "Version 3");
      assert.equal(await browser.evaluate("document.activeElement?.dataset.makeCurrent"), "ask");
    }
    assert.equal(existsSync(join(at.world.store, DOCUMENT)), false);
  });

  test("the words close when another version is opened", async () => {
    await ask(3);
    await browser.key("p");
    await browser.until(`${isShown(2)} && !${TOLD}`, "Version 2 without the words");
    await browser.key("n");
    await browser.until(isShown(3), "Version 3");
    assert.equal(await browser.evaluate(`Boolean(${TOLD})`), false);
  });

  test("a refusal is said in the words, and the current version stays", async () => {
    const current = join(at.world.store, DOCUMENT);
    await ask(3);
    await browser.evaluate(`(() => {
      const real = window.fetch;
      window.fetch = (url, init) => String(url).includes('/api/asset-current')
        ? Promise.resolve(new Response(JSON.stringify({ error: 'Version 3 of lantern has no result' }), { status: 409 }))
        : real(url, init);
    })()`);
    await press("Make Version 3 current");
    await browser.until(
      `${TOLD}?.querySelector('[role="alert"]')?.textContent.includes('has no result')`,
      "the refusal",
    );
    assert.equal(await browser.evaluate(CURRENT), "Version 5");
    assert.equal(existsSync(current), false);
  });

  test("a choice made in the chat shows on an open page without a reload", async () => {
    await open(LAPTOP, "type=2d&asset=lantern&version=2", `${isShown(2)} && ${CURRENT} === 'Version 5'`);
    await browser.evaluate("window.isTheSamePage = true");
    keep(3);
    await browser.until(`${CURRENT} === 'Version 3'`, "the choice of the chat", LIVE_UPDATE_MS);
    assert.equal(await browser.evaluate(NOW), "Version 2 of 5 · Version 3 is current");
    keep(1);
    await browser.until(`${CURRENT} === 'Version 1'`, "the next choice of the chat", LIVE_UPDATE_MS);
    assert.equal(await browser.evaluate("window.isTheSamePage"), true);
  });

  test("a choice made while the page opens shows too", async () => {
    const { identifier } = await browser.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        const real = window.fetch;
        const waits = new Promise((go) => { window.letTheSummaryPass = go; });
        window.fetch = (url, init) => String(url).endsWith('/api/summary') ? waits.then(() => real(url, init)) : real(url, init);
        const Real = window.EventSource;
        window.EventSource = class extends EventTarget {
          constructor(url) {
            super();
            waits.then(() => setTimeout(() => {
              const source = new Real(url);
              for (const type of ['update', 'still']) source.addEventListener(type, (event) => this.dispatchEvent(new MessageEvent(type, { data: event.data })));
              source.onopen = () => this.onopen?.();
            }, 1500));
          }
          close() {}
        };
      })()`,
    });
    try {
      keep(38, "oil-lamp");
      await open(LAPTOP, "type=2d&asset=oil-lamp&version=2", `${isShown(2)} && ${CURRENT} === 'Version 38'`);
      keep(39, "oil-lamp");
      await browser.evaluate("window.letTheSummaryPass()");
      await browser.until(`${CURRENT} === 'Version 39'`, "the choice made meanwhile", LIVE_UPDATE_MS);
    } finally {
      await browser.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    }
  });

  test("a choice recorded from a Fleet Task says where the person said it", async () => {
    const kept_by = "owner, through Fleet Task lamps, through winter, session lamp-chat";
    keepVersion(at.world.store, "lantern", { version: 3, kept_by, was: 5 });
    await open(LAPTOP, "type=2d&asset=lantern&version=3", `${isShown(3)} && ${TOLD}`);
    assert.match(
      await browser.evaluate<string>(`${TOLD}.textContent`),
      /kept by you on [^.]+, through Fleet Task lamps, through winter, session lamp-chat\./,
    );
  });

  test("Undo is offered only for the choice this page made", async () => {
    await ask(3);
    await press("Make Version 3 current");
    await browser.until(button("Undo"), "Undo");
    keep(2);
    await browser.until(`${CURRENT} === 'Version 2'`, "the choice of the chat", LIVE_UPDATE_MS);
    keep(3);
    await browser.until(`${CURRENT} === 'Version 3' && ${TOLD}`, "the next choice of the chat", LIVE_UPDATE_MS);
    assert.equal(await browser.evaluate(`Boolean(${button("Undo")})`), false);
  });

  test("confirming what the chat has just chosen offers no Undo", async () => {
    await ask(3);
    keep(3);
    await browser.evaluate(`${button("Make Version 3 current")}?.click()`);
    await browser.until(`${CURRENT} === 'Version 3' && ${button("Follow the newest again")}`, "Version 3 is current");
    assert.equal(await browser.evaluate(`Boolean(${button("Undo")})`), false);
  });

  test("the question is gone when the asset is closed and opened again", async () => {
    await ask(3);
    await browser.evaluate("document.querySelector('.asset-bar .crumb a').click()");
    await browser.until("!document.querySelector('.asset-view')", "the list");
    await browser.evaluate("history.back()");
    await browser.until(isShown(3), "the asset again");
    assert.equal(await browser.evaluate(`Boolean(${TOLD})`), false);
  });

  test("the focus goes to the words after a choice, and to the control after Undo", async () => {
    await ask(3);
    await press("Make Version 3 current");
    await browser.until(
      `document.activeElement?.textContent.startsWith('Version 3 is the current version')`,
      "the words",
    );
    await press("Undo");
    await browser.until("document.activeElement?.dataset.makeCurrent === 'ask'", "the control");
  });

  test("a version made after the choice is named as newer", async () => {
    keep(3);
    const file = join(at.world.store, DOCUMENT);
    const { assets: kept } = JSON.parse(readFileSync(file, "utf8")) as { assets: { lantern: object } };
    const early = { ...kept.lantern, kept_at: "2026-12-16T18:00:00.000Z" };
    writeFileSync(file, JSON.stringify({ schema: 1, assets: { lantern: early } }));
    await open(LAPTOP, "type=2d&asset=lantern", isShown(3));
    assert.equal(await browser.evaluate(NOW), "Version 3 of 5 · current, kept by you · Version 5 is newer");
  });
});
