import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { saveAttached } from "../../core/src/attached.ts";
import { SECRET, withAPerson } from "./asset-current-support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { type Side, snapshot } from "./command-support.ts";
import { startDashboard } from "./dashboard-server.ts";
import {
  addStyleTest,
  addTallAsset,
  addTriedAsset,
  storeOfVersions,
  STYLE_TEST,
  TALL,
  TEXTURED,
  TRIED,
  TWO_TRIES,
} from "./version-store.ts";

const chromium = findChromium();
const viewportOf = (name: string) => VIEWPORTS.find((v) => v.name === name) as Viewport;
const LAPTOP = viewportOf("laptop");
const PHONE = viewportOf("phone-390");
const LIVE_UPDATE_MS = 20_000;
const VERSIONS_RETRY_MS = 5000;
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
    await addTallAsset(at.world);
    await addTriedAsset(at.world);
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

  test("a question that was left is closed when its entry is shown again", async () => {
    const isAt = (version: number) => `${SHOWN}?.dataset.version === '${version}'`;
    await openAttached();
    await press("Detach");
    await browser.until("document.querySelector('#detach-question')", "the question");
    await browser.key("n");
    await browser.until(isAt(3), "Version 3");
    await press("Make Version 3 current…");
    await browser.until("document.querySelector('#current-question')", "the other question");
    await browser.key("p");
    await browser.until(IS_ATTACHED_SHOWN, "the attached result again");
    assert.equal(await browser.evaluate("document.querySelector('#detach-question')"), null);
    await browser.key("n");
    await browser.until(isAt(3), "Version 3 again");
    assert.equal(await browser.evaluate("document.querySelector('#current-question')"), null);
  });

  test("a refused detach is told also after the person moved on", async () => {
    await openAttached();
    await browser.evaluate(`(() => {
      const send = window.fetch;
      window.fetch = async (address, options) => {
        if (!String(address?.url ?? address).includes('/api/asset-detach')) return send(address, options);
        await new Promise((resolve) => { window.answerDetach = resolve; });
        return new Response(JSON.stringify({ error: 'the link is busy' }), { status: 409 });
      };
    })()`);
    await press("Detach");
    await press("Detach it");
    await browser.until("window.answerDetach", "the detach to be sent");
    await browser.key("n");
    await browser.until(`${SHOWN}?.dataset.version === '3'`, "Version 3");
    await browser.evaluate("window.answerDetach()");
    await browser.until("document.body.textContent.includes('the link is busy')", "the refusal");
    assert.equal(await browser.evaluate(`${SHOWN}?.dataset.version`), "3");
  });

  test("a comparison read while the connection fails is read again", async () => {
    const alert = "document.querySelector('.asset-compare [role=alert]')?.textContent";
    await open(
      LAPTOP,
      `type=2d&asset=lantern&compare=${encodeURIComponent(`2-${ORIGIN}`)}`,
      "document.querySelector('#compare-b')",
    );
    await browser.evaluate(`(() => {
      const send = window.fetch;
      window.fetch = async (address, options) => {
        if (window.isBack || !String(address?.url ?? address).includes('/api/asset-compare')) return send(address, options);
        throw new TypeError('Failed to fetch');
      };
    })()`);
    saveAttached(at.world.store, "lantern", [link, { ...link, from: "anvil" }]);
    await browser.until(alert, "the notice", LIVE_UPDATE_MS);
    await browser.evaluate("window.isBack = true");
    await browser.until(`!${alert}`, "the notice to go", LIVE_UPDATE_MS);
  });

  test("while the page is hidden nothing is read again", async () => {
    await open(
      LAPTOP,
      `type=2d&asset=lantern&compare=${encodeURIComponent(`2-${ORIGIN}`)}`,
      "document.querySelector('#compare-b')",
    );
    await browser.evaluate(`(() => {
      const send = window.fetch;
      window.reads = 0;
      window.fetch = async (address, options) => {
        if (!String(address?.url ?? address).includes('/api/asset-compare')) return send(address, options);
        window.reads += 1;
        throw new TypeError('Failed to fetch');
      };
    })()`);
    saveAttached(at.world.store, "lantern", [link, { ...link, from: "anvil" }]);
    await browser.until("window.reads > 0", "the lost read", LIVE_UPDATE_MS);
    await browser.evaluate(
      "Object.defineProperty(document, 'hidden', { get: () => true, configurable: true }); window.reads = 0",
    );
    await new Promise((resolve) => setTimeout(resolve, VERSIONS_RETRY_MS * 2));
    assert.equal(await browser.evaluate("window.reads"), 0);
  });

  test("an attached model without a picture says so in 2D, and leads to its 3D view", async () => {
    const key = `${TALL}@${TEXTURED}`;
    saveAttached(at.world.store, "lantern", [{ ...link, from: TALL, version: TEXTURED }]);
    await open(LAPTOP, `type=2d&asset=lantern&attached=${encodeURIComponent(key)}`, `${READING}?.includes('Origin')`);
    assert.match(await browser.evaluate(`${HERO}.textContent`), /Version 3 has a 3D model and no picture of its own/);
    await press("Show the 3D model");
    await browser.until(`${VIEWS}[0]?.dataset.loaded === 'true'`, "the model");
    assert.equal(await browser.evaluate("new URLSearchParams(location.search).get('attached')"), key);
  });

  test("a picture that is not on this computer is not asked for as the large one", async () => {
    const files = ["picture/r1/front.png", "shape/r1/still.png"].map((file) => join(at.world.store, STYLE_TEST, file));
    const kept = files.map((file) => readFileSync(file));
    for (const file of files) rmSync(file);
    try {
      await open(
        LAPTOP,
        `type=2d&asset=lantern&attached=${encodeURIComponent(ORIGIN)}`,
        `${READING}?.includes('Origin')`,
      );
      assert.match(await browser.evaluate(`${HERO}.textContent`), /Version 1 has a 3D model and no picture of its own/);
      const asked = "performance.getEntriesByType('resource').map(({ name }) => decodeURIComponent(name))";
      assert.deepEqual(
        await browser.evaluate(`${asked}.filter((name) => name.includes('/img/') && name.includes('still.png'))`),
        [],
      );
    } finally {
      for (const [index, file] of files.entries()) writeFileSync(file, kept[index] as Buffer);
    }
  });

  test("an attached result with two tries says so", async () => {
    saveAttached(at.world.store, "lantern", [{ ...link, from: TRIED, version: TWO_TRIES }]);
    const said = "document.querySelector('.version-entry.is-attached small')?.textContent";
    await open(LAPTOP, "type=2d&asset=lantern", said);
    assert.equal(await browser.evaluate(said), "2 Dec · 2 tries · 2 to 3 clips");
  });

  test("a damaged document is named in an open comparison", async () => {
    const alert = "document.querySelector('.asset-compare [role=alert]')?.textContent";
    writeFileSync(join(at.world.store, ATTACHED), "{");
    await open(LAPTOP, `type=2d&asset=lantern&compare=${encodeURIComponent(`2-${ORIGIN}`)}`, alert);
    assert.match(await browser.evaluate(alert), /attached\.json/);
  });

  test("a live update keeps the focus on the button of a question", async () => {
    const isLive = (count: number) => `${NAMES}.filter((name) => name === 'Attached').length === ${count}`;
    const focused = "document.activeElement?.textContent";
    await openAttached();
    await press("Detach");
    await browser.evaluate(`${pressable("Detach it")}.focus()`);
    saveAttached(at.world.store, "lantern", [link, { ...link, from: "anvil" }]);
    await browser.until(isLive(2), "the second one", LIVE_UPDATE_MS);
    assert.equal(await browser.evaluate(focused), "Detach it");
    await open(LAPTOP, "type=2d&asset=lantern&version=3", `${SHOWN}?.dataset.version === '3'`);
    await press("Make Version 3 current…");
    await browser.evaluate("document.querySelector('[data-make-current=make]').focus()");
    saveAttached(at.world.store, "lantern", [link]);
    await browser.until(isLive(1), "one again", LIVE_UPDATE_MS);
    assert.equal(await browser.evaluate(focused), "Make Version 3 current");
  });

  test("the address forgets a detached result also when the live update comes before the answer", async () => {
    await openAttached();
    await browser.evaluate(`(() => {
      const send = window.fetch;
      window.fetch = async (address, options) => {
        const answer = await send(address, options);
        if (String(address?.url ?? address).includes('/api/asset-detach'))
          await new Promise((resolve) => { window.answerDetach = resolve; });
        return answer;
      };
    })()`);
    await press("Detach");
    await press("Detach it");
    await browser.until(`window.answerDetach && !${NAMES}.includes('Attached')`, "the live update", LIVE_UPDATE_MS);
    await browser.evaluate("window.answerDetach()");
    await browser.until("!new URLSearchParams(location.search).has('attached')", "the address without it");
  });

  test("an attached result that cannot be read is not offered in compare", async () => {
    saveAttached(at.world.store, "lantern", [{ ...link, version: 9 }]);
    const entry = "document.querySelector('.asset-compare .version-entry.is-attached a')";
    await open(LAPTOP, "type=2d&asset=lantern&compare=2-3", entry);
    assert.deepEqual(
      await browser.evaluate(
        `[${entry}.getAttribute('aria-disabled'), ${entry}.hasAttribute('href'), ${entry}.hasAttribute('data-shift-href')]`,
      ),
      ["true", false, false],
    );
  });

  test("a comparison whose attached result is detached elsewhere says so and keeps its choice", async () => {
    const right = "document.querySelector('#compare-b')?.value";
    await open(
      LAPTOP,
      `type=2d&asset=lantern&compare=${encodeURIComponent(`2-${ORIGIN}`)}`,
      `${right} === '${ORIGIN}'`,
    );
    saveAttached(at.world.store, "lantern", []);
    await browser.until(
      "document.querySelector('.asset-compare [role=alert]')?.textContent.includes('is not attached to lantern')",
      "the notice",
      LIVE_UPDATE_MS,
    );
    assert.equal(await browser.evaluate(right), ORIGIN);
  });

  test("the open origin shows each asset it is also shown on once, without a reload", async () => {
    const also = "document.querySelector('.also-shown')?.textContent";
    saveAttached(at.world.store, "lantern", []);
    await open(LAPTOP, "type=2d&asset=anvil", `${SHOWN} && !${also}`);
    saveAttached(at.world.store, "lantern", [
      { ...link, from: "anvil" },
      { ...link, from: "anvil", version: 2 },
    ]);
    await browser.until(also, "where it is also shown", LIVE_UPDATE_MS);
    assert.equal(await browser.evaluate(also), "Also shown on lantern");
    saveAttached(at.world.store, "lantern", []);
    await browser.until(`!${also}`, "the note to go", LIVE_UPDATE_MS);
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
