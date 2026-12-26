import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { saveAttached } from "../../core/src/attached.ts";
import { SECRET, withAPerson } from "./asset-current-support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { type Side, snapshot } from "./command-support.ts";
import { startDashboard } from "./dashboard-server.ts";
import { addStyleTest, storeOfVersions, STYLE_TEST } from "./version-store.ts";

const chromium = findChromium();
const viewportOf = (name: string) => VIEWPORTS.find((v) => v.name === name) as Viewport;
const LAPTOP = viewportOf("laptop");
const PHONE = viewportOf("phone-390");
const LIVE_UPDATE_MS = 20_000;
const ATTACHED = join("_pipeline", "attached.json");
const REASON = "the violet glass test that led to the new style";
const ORIGIN = `${STYLE_TEST}@1`;

const NAMES = "[...document.querySelectorAll('.version-entry b')].map((e) => e.textContent)";
const SHOWN = `document.querySelector('.version-entry a[aria-current="true"]')?.closest('li')`;
const NOW = "document.querySelector('.version-now')?.textContent";
const HERO = "document.querySelector('.asset-hero')";
const READING = "document.querySelector('.version-reading')?.textContent.replace(/\\s+/g, ' ')";
const BUTTONS = "[...document.querySelectorAll('.asset-view :is(button, a)')]";
const pressable = (name: string) => `${BUTTONS}.find((e) => e.textContent.trim() === ${JSON.stringify(name)})`;
const VIEWS = "[...document.querySelectorAll('.turntable-view')]";
const IS_ATTACHED_SHOWN = `${SHOWN}?.dataset.origin === '${ORIGIN}' && ${READING}?.includes('Origin')`;

describe("Assets: a result made under another name on the line of an asset", {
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
  const openAttached = (viewport = LAPTOP, type = "2d") =>
    open(viewport, `type=${type}&asset=lantern&attached=${encodeURIComponent(ORIGIN)}`, IS_ATTACHED_SHOWN);
  const press = async (name: string) => {
    await browser.until(pressable(name), name);
    await browser.evaluate(`${pressable(name)}.click()`);
  };
  const link = {
    from: STYLE_TEST,
    version: 1,
    reason: REASON,
    attached_at: "2026-12-20T10:02:11Z",
    attached_by: "owner",
  };

  before(async () => {
    at = withAPerson(await storeOfVersions());
    await addStyleTest(at.world);
    dashboard = await startDashboard(["--config", at.config], { env: at.world.env });
    assets = `${dashboard.base}/p/demo/assets`;
    browser = await Browser.launch(chromium as string, { webgl: true });
    await browser.open(assets, "document.querySelector('.asset-tile')");
    await browser.evaluate(`localStorage.setItem('thurcast-fleet-secret', ${JSON.stringify(SECRET)})`);
  });
  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });
  beforeEach(() => {
    rmSync(join(at.world.store, ATTACHED), { force: true });
    saveAttached(at.world.store, "lantern", [link]);
  });

  for (const viewport of [LAPTOP, PHONE])
    test(`it stands between the versions with its origin and reason, at ${viewport.name}`, async () => {
      await openAttached(viewport);
      assert.deepEqual(await browser.evaluate(NAMES), [
        "Version 1",
        "Version 2",
        "Attached",
        "Version 3",
        "Version 4",
        "Version 5",
      ]);
      assert.equal(
        await browser.evaluate("document.querySelector('.version-head b').textContent"),
        "5 versions · 1 attached",
      );
      assert.equal(await browser.evaluate(NOW), "attached result · Version 5 is current");
      const reading = await browser.evaluate<string>(READING);
      assert.match(reading, /made as lantern-style-test, Version 1, on 14 Dec · attached on 20 Dec by you/);
      assert.match(reading, /“the violet glass test that led to the new style”/);
      assert.match(reading, /not compared: made under another name · compare with Version 2/);
      assert.match(reading, /picture model, revision 9be02d/);
      const node = `getComputedStyle(${SHOWN}.querySelector('.version-node'), '::after').borderTopStyle`;
      assert.equal(await browser.evaluate(node), "dashed");
      assert.match(await browser.evaluate(`${HERO}.querySelector('img').src`), /lantern-style-test/);
      assert.equal(await browser.evaluate("document.documentElement.scrollWidth > innerWidth"), false);
      const offered = await browser.evaluate<string[]>(`${BUTTONS}.map((e) => e.textContent.trim())`);
      assert.deepEqual(
        offered.filter((name) => /current…|Regenerate|Review|Details/.test(name)),
        [],
        "nothing on it approves, regenerates or makes current",
      );
    });

  test("its 3D model is shown, and N and P step through it", async () => {
    await openAttached(LAPTOP, "3d");
    await browser.until(`${VIEWS}[0]?.dataset.loaded === 'true'`, "the model");
    assert.match(await browser.evaluate(`${HERO}.innerHTML`), /lantern-style-test/);
    await browser.key("n");
    await browser.until(`${SHOWN}?.dataset.version === '3'`, "Version 3");
    await browser.key("p");
    await browser.until(IS_ATTACHED_SHOWN, "the attached result again");
    await browser.key("p");
    await browser.until(`${SHOWN}?.dataset.version === '2'`, "Version 2");
  });

  test("compared with a version it stands on the right, with one camera and no steps", async () => {
    await open(
      LAPTOP,
      `type=3d&asset=lantern&compare=${encodeURIComponent(`3-${ORIGIN}`)}`,
      `${VIEWS}.filter((e) => e.dataset.loaded === 'true').length === 2`,
    );
    const words = await browser.evaluate<string>("document.querySelector('.asset-compare').textContent");
    assert.match(words, /not compared: made under another name/);
    assert.match(words, /One camera/);
    assert.deepEqual(await browser.evaluate("document.querySelectorAll('.compare-step').length"), 0);
    await browser.key("p");
    await browser.until(
      `new URLSearchParams(location.search).get('compare') === '2-${ORIGIN}' && document.querySelectorAll('.compare-picture img').length === 2`,
      "Version 2 beside it, as stills",
    );
    await press("Open attached result");
    await browser.until(IS_ATTACHED_SHOWN, "the attached result alone");
  });

  test("a click on it in compare picks it for the right, and N and P pass over it", async () => {
    const pairIs = (pair: string) => `new URLSearchParams(location.search).get('compare') === '${pair}'`;
    const entry = `document.querySelector('.version-entry.is-attached a')`;
    await open(LAPTOP, "type=2d&asset=lantern&compare=3-5", entry);
    await browser.key("p");
    await browser.until(pairIs("2-5"), "Version 2 on the left");
    await browser.evaluate(`${entry}.click()`);
    await browser.until(pairIs(`2-${ORIGIN}`), "the attached result on the right");
    await browser.until(`${entry}.getAttribute('aria-current') === 'true'`, "its mark");
    assert.equal(await browser.evaluate(`${entry}.getAttribute('aria-disabled')`), null);
    await browser.key("n");
    await browser.until(pairIs(`3-${ORIGIN}`), "Version 3 on the left");
  });

  test("C and compare with Version 2 open the two beside each other", async () => {
    await openAttached();
    await browser.key("c");
    await browser.until("document.querySelectorAll('.compare-picture img').length === 2", "the two pictures");
    assert.equal(await browser.evaluate("new URLSearchParams(location.search).get('compare')"), `2-${ORIGIN}`);
  });

  test("Detach asks first, and then takes only the link away", async () => {
    const before = snapshot(at.world.store);
    await openAttached();
    await press("Detach");
    await browser.until("document.activeElement?.id === 'detach-question'", "the question");
    const asked = await browser.evaluate<string>("document.querySelector('.version-told').textContent");
    assert.match(asked, /Detach Version 1 of lantern-style-test from lantern\?/);
    assert.match(asked, /only the link/);
    await browser.key("Escape");
    await browser.until("!document.querySelector('#detach-question')", "the question to close");
    assert.deepEqual(snapshot(at.world.store), before);

    await press("Detach");
    await press("Detach it");
    await browser.until(`!${NAMES}.includes('Attached') && ${SHOWN}?.dataset.version === '5'`, "the current version");
    assert.deepEqual(JSON.parse(readFileSync(join(at.world.store, ATTACHED), "utf8")).assets, {});
    const { [ATTACHED]: _then, ...left } = snapshot(at.world.store);
    const { [ATTACHED]: _first, ...untouched } = before;
    assert.deepEqual(left, untouched);
  });

  test("its own asset says where it is also shown, and leads there and back", async () => {
    await openAttached();
    await press(`Open ${STYLE_TEST}`);
    await browser.until(`new URLSearchParams(location.search).get('asset') === '${STYLE_TEST}'`, "its own asset");
    const also = "document.querySelector('.also-shown')?.textContent";
    await browser.until(also, "where it is also shown");
    assert.equal(await browser.evaluate(also), "Also shown on lantern");
    await press("lantern");
    await browser.until(IS_ATTACHED_SHOWN, "the attached result");
  });

  test("an open page shows a result attached or detached elsewhere", async () => {
    rmSync(join(at.world.store, ATTACHED), { force: true });
    await open(LAPTOP, "type=2d&asset=lantern&version=3", `${SHOWN}?.dataset.version === '3'`);
    assert.equal((await browser.evaluate<string[]>(NAMES)).includes("Attached"), false);
    saveAttached(at.world.store, "lantern", [link]);
    await browser.until(`${NAMES}.includes('Attached')`, "the attached result", LIVE_UPDATE_MS);
    saveAttached(at.world.store, "lantern", []);
    await browser.until(`!${NAMES}.includes('Attached')`, "the line without it", LIVE_UPDATE_MS);
  });

  test("an attached result that cannot be read says so and can be detached", async () => {
    saveAttached(at.world.store, "lantern", [{ ...link, version: 9 }]);
    await open(
      LAPTOP,
      `type=2d&asset=lantern&attached=${encodeURIComponent(`${STYLE_TEST}@9`)}`,
      `${READING}?.includes('Origin')`,
    );
    assert.match(await browser.evaluate(`${HERO}.textContent`), /lantern-style-test has no Version 9/);
    assert.ok(await browser.evaluate(`Boolean(${pressable("Detach")})`));
  });
});
