import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { keepVersion } from "../../core/src/current-version.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";
import {
  addTriedAsset,
  CLIPLESS,
  FIRST_TRY,
  NOT_HERE,
  storeOfClips,
  THREE_CLIPS,
  TRIED,
  TWO_AGAIN,
  TWO_CLIPS,
  TWO_TRIES,
  TWO_TWICE,
} from "./version-store.ts";

const chromium = findChromium();
const viewportOf = (name: string) => VIEWPORTS.find((v) => v.name === name) as Viewport;
const LAPTOP = viewportOf("laptop");
const PHONE = viewportOf("phone-390");

const VIEWERS = "[...document.querySelectorAll('.model-viewer')]";
const viewsLoaded = (count: number) =>
  `${VIEWERS}.length === ${count} && ${VIEWERS}.every((e) => e.querySelector('.turntable-view').dataset.loaded === 'true')`;
const isShown = (version: number) =>
  `document.querySelector('.version-row')?.dataset.shown === '${version}' && document.querySelector('.turntable-slot')?.dataset.model.includes('r${version}') && ${viewsLoaded(1)}`;
const stateOf = (viewer: string) =>
  `(() => { const e = ${viewer}; return { clip: e.querySelector('.mv-clips [aria-pressed="true"]')?.textContent.trim() ?? null, at: Number(e.querySelector('.mv-moment input')?.value ?? 0), isPlaying: Boolean(e.querySelector('[data-clip=toggle][aria-label=Pause]')), says: e.querySelector('.mv-no-clip')?.textContent ?? '' }; })()`;
const CLIPS = `${VIEWERS}.map((each) => ${stateOf("each")})`;
const row = (name: string) =>
  `[...document.querySelectorAll('.version-reading > div')].find((e) => e.querySelector('dt').textContent === '${name}')?.querySelector('dd').textContent`;
const small = (version: number) => `document.querySelector('#version-${version} small').textContent`;

type ClipState = { clip: string | null; at: number; isPlaying: boolean; says: string };

describe("Assets: the movements of a model from one version to the next", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let dashboard: { server: ChildProcess; base: string };
  let assets: string;
  let store: string;

  const open = async (viewport: Viewport, version: number) => {
    await browser.viewport(viewport);
    await browser.open(`${assets}?type=3d&asset=lantern&version=${version}`, isShown(version));
  };
  const compare = async (viewport: Viewport, pair: string) => {
    await browser.viewport(viewport);
    await browser.open(`${assets}?type=3d&asset=lantern&compare=${pair}`, viewsLoaded(2));
  };
  const clips = () => browser.evaluate<ClipState[]>(CLIPS);
  const play = (name: string, viewer = 0) =>
    browser.evaluate(
      `[...${VIEWERS}[${viewer}].querySelectorAll('.mv-clips button')].find((b) => b.textContent.trim() === '${name}').click()`,
    );
  const seek = (seconds: number, viewer = 0) =>
    browser.evaluate(
      `(() => { const bar = ${VIEWERS}[${viewer}].querySelector('.mv-moment input'); bar.value = ${seconds}; bar.dispatchEvent(new Event('input', { bubbles: true })); })()`,
    );
  const press = (action: string, viewer = 0) =>
    browser.evaluate(`${VIEWERS}[${viewer}].querySelector('[data-clip="${action}"]').click()`);
  const stepTo = async (key: "p" | "n", version: number) => {
    await browser.key(key);
    await browser.until(isShown(version), `Version ${version}`);
  };
  const near = (a: number | undefined, b: number | undefined, within = 0.001) =>
    assert.ok(Math.abs((a ?? 0) - (b ?? 9)) <= within, `${a} is within ${within} of ${b}`);

  before(async () => {
    const { world, config } = await storeOfClips();
    store = world.store;
    await addTriedAsset(world);
    keepVersion(world.store, "lantern", { version: TWO_CLIPS, kept_by: "owner", was: NOT_HERE });
    dashboard = await startDashboard(["--config", config], { env: world.env });
    assets = `${dashboard.base}/p/demo/assets`;
    browser = await Browser.launch(chromium as string, { webgl: true });
    await browser.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
  });

  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  test("the row counts the clips of a version, and the line under it says what moved", async () => {
    await open(LAPTOP, THREE_CLIPS);
    assert.match(await browser.evaluate<string>(small(THREE_CLIPS)), /· 3 clips$/);
    assert.match(await browser.evaluate<string>(small(TWO_CLIPS)), /· 2 clips$/);
    assert.doesNotMatch(await browser.evaluate<string>(small(CLIPLESS)), /clip/);
    assert.equal(
      await browser.evaluate(row("Moved")),
      "added: wave 0.5 s · replaced: walk 1.0 s → 1.5 s · same: idle 2.0 s",
    );
    await stepTo("n", TWO_AGAIN);
    assert.match(await browser.evaluate<string>(row("Moved")), /removed: wave 0\.5 s$/);
    await open(LAPTOP, CLIPLESS);
    assert.equal(await browser.evaluate(row("Moved")), "no clips");
    await browser.open(
      `${assets}?type=3d&asset=lantern&version=${NOT_HERE}`,
      `document.querySelector('.version-row')?.dataset.shown === '${NOT_HERE}'`,
    );
    assert.equal(await browser.evaluate(row("Moved")), "clips not read: file not on this computer");
  });

  test("with several tries the line is about the one on show, also in the newest version", async () => {
    const opensAndTells = async (model: string, moved: string, count: string) => {
      const shown = "decodeURIComponent(document.querySelector('.asset-hero [data-model]').dataset.model)";
      assert.match(await browser.evaluate<string>(shown), new RegExp(`${model}/model\\.glb`));
      assert.equal(await browser.evaluate(row("Moved")), moved);
      assert.match(await browser.evaluate<string>(small(TWO_TRIES)), new RegExp(`· ${count}$`));
    };
    const openTries = async (query = "") => {
      await browser.viewport(LAPTOP);
      await browser.open(`${assets}?type=3d&asset=${TRIED}&version=${TWO_TRIES}${query}`, viewsLoaded(1));
    };
    const SECOND = "seed 3: same: walk 1.0 s, idle 2.0 s";
    await openTries();
    await opensAndTells("r1-1", "seed 2: added: wave 0.5 s · same: walk 1.0 s, idle 2.0 s", "2 to 3 clips");
    await openTries(`&model=${encodeURIComponent(`${TRIED}/move/r1-2/model.glb`)}`);
    await opensAndTells("r1-2", SECOND, "2 to 3 clips");

    const manifest = join(store, TRIED, "manifest.json");
    const kept = readFileSync(manifest, "utf8");
    const { "r1-3": _after, ...rounds } = JSON.parse(kept).rounds;
    writeFileSync(manifest, JSON.stringify({ ...JSON.parse(kept), rounds }));
    const model = join(store, FIRST_TRY);
    const whole = readFileSync(model);
    try {
      await openTries();
      await opensAndTells("r1-2", SECOND, "2 to 3 clips");
      writeFileSync(model, whole.subarray(0, whole.length / 2));
      await openTries();
      await opensAndTells("r1-2", SECOND, "2 clips");
      rmSync(model);
      await openTries();
      await opensAndTells("r1-2", SECOND, "2 clips");
    } finally {
      writeFileSync(model, whole);
      writeFileSync(manifest, kept);
    }
  });

  test("the row can show only the versions with clips", async () => {
    await open(LAPTOP, THREE_CLIPS);
    await browser.evaluate("document.querySelector('[data-versions=filter][data-value=clips]').click()");
    assert.deepEqual(
      await browser.evaluate(
        "[...document.querySelectorAll('.version-entry:not([hidden])')].map((e) => Number(e.dataset.version))",
      ),
      [TWO_CLIPS, THREE_CLIPS, TWO_AGAIN, TWO_TWICE],
    );
  });

  test("another version keeps the clip and its time, and one without it stays at rest and says so", async () => {
    await open(LAPTOP, THREE_CLIPS);
    await play("walk");
    await seek(0.46);
    await stepTo("p", TWO_CLIPS);
    const [kept] = await clips();
    assert.deepEqual([kept?.clip, kept?.isPlaying, kept?.says], ["walk", false, ""]);
    near(kept?.at, 0.46);
    await stepTo("p", CLIPLESS);
    assert.deepEqual((await clips())[0], {
      clip: null,
      at: 0,
      isPlaying: false,
      says: `Version ${CLIPLESS} has no clip walk`,
    });
    await stepTo("n", TWO_CLIPS);
    near((await clips())[0]?.at, 0.46);
  });

  test("on a phone the sentence is clear of the buttons on the model", async () => {
    await open(PHONE, TWO_CLIPS);
    await play("walk");
    await stepTo("p", CLIPLESS);
    assert.ok(
      await browser.evaluate(
        "document.querySelector('.mv-no-clip').getBoundingClientRect().bottom <= document.querySelector('.mv-stage-tools').getBoundingClientRect().top",
      ),
    );
  });

  test("a clip that another version does not hold leaves its other clips to play", async () => {
    await open(LAPTOP, THREE_CLIPS);
    await play("wave");
    await stepTo("n", TWO_AGAIN);
    const [without] = await clips();
    assert.deepEqual([without?.clip, without?.isPlaying], [null, false]);
    assert.equal(without?.says, `Version ${TWO_AGAIN} has no clip wave`);
    await play("idle");
    const [playing] = await clips();
    assert.deepEqual([playing?.clip, playing?.says], ["idle", ""]);
  });

  test("a clip that plays goes on playing from the same moment", async () => {
    await open(LAPTOP, THREE_CLIPS);
    await browser.evaluate(`document.querySelector('[data-clip=speed][value="0.25"]').click()`);
    await seek(0.2);
    await play("walk");
    const seen = await browser.evaluate<{ left: number; found: ClipState }>(
      `new Promise((done) => {
        const old = ${VIEWERS}[0];
        const left = ${stateOf("old")}.at;
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', bubbles: true }));
        const look = () => {
          const now = ${VIEWERS}[0];
          if (now && now !== old && now.querySelector('.turntable-view').dataset.loaded === 'true') done({ left, found: ${stateOf("now")} });
          else requestAnimationFrame(look);
        };
        look();
      })`,
    );
    assert.deepEqual([seen.found.clip, seen.found.isPlaying], ["walk", true]);
    near(seen.found.at, seen.left, 0.1);
    await browser.evaluate(`document.querySelector('[data-clip=speed][value="1"]').click()`);
  });

  for (const viewport of [LAPTOP, PHONE])
    test(`two versions share one clock, from either side, at ${viewport.name}`, async () => {
      await compare(viewport, `${TWO_CLIPS}-${THREE_CLIPS}`);
      await play("walk");
      await seek(0.5);
      for (const side of [0, 1]) {
        const [before] = await clips();
        await press("forward", side);
        const [left, right] = await clips();
        assert.ok((left?.at ?? 0) > (before?.at ?? 0), `the step on side ${side} moves the clock`);
        assert.deepEqual([left?.clip, right?.clip], ["walk", "walk"]);
        near(left?.at, right?.at);
      }
      await browser.key(",");
      const [left, right] = await clips();
      near(left?.at, right?.at);
      await press("toggle", 1);
      await browser.until(`${CLIPS}.every(({ isPlaying }) => isPlaying)`, "both to play");
      const together = await browser.evaluate<ClipState[]>(
        `new Promise((done) => setTimeout(() => requestAnimationFrame(() => done(${CLIPS})), 200))`,
      );
      near(Math.min(together[0]?.at ?? 0, 1), Math.min(together[1]?.at ?? 0, 1), 0.001);
      await browser.key(" ");
      await browser.until(`${CLIPS}.every(({ isPlaying }) => !isPlaying)`, "both to pause");
      assert.ok(
        await browser.evaluate(
          "[...document.querySelectorAll('.compare-model .mv-animations .segmented')].every((e) => e.scrollWidth <= e.clientWidth && e.getBoundingClientRect().right <= e.closest('.compare-model').getBoundingClientRect().right + 1)",
        ),
        "every speed is in view",
      );
      assert.ok(
        await browser.evaluate("document.documentElement.scrollWidth <= innerWidth"),
        "the page does not scroll sideways",
      );
    });

  test("the side without the clip is at rest and says so, and the other one plays", async () => {
    await compare(LAPTOP, `${TWO_CLIPS}-${THREE_CLIPS}`);
    await play("wave", 1);
    await seek(0.25, 1);
    const [left, right] = await clips();
    assert.deepEqual([left?.clip, left?.at, left?.says], [null, 0, `Version ${TWO_CLIPS} has no clip wave`]);
    assert.deepEqual([right?.clip, right?.at, right?.says], ["wave", 0.25, ""]);
  });

  test("past the end of the shorter clip, the longer one stays the clock", async () => {
    await compare(LAPTOP, `${TWO_CLIPS}-${THREE_CLIPS}`);
    await play("walk");
    await seek(1.3, 1);
    const times = async () => (await clips()).map(({ at }) => at);
    assert.deepEqual(await times(), [1, 1.3]);
    await browser.evaluate(`${VIEWERS}[0].querySelector('[data-clip=speed][value="0.5"]').click()`);
    assert.deepEqual(await times(), [1, 1.3], "a speed moves no time");
    assert.deepEqual(
      await browser.evaluate(`${VIEWERS}.map((e) => e.querySelector('[data-clip=speed][aria-pressed="true"]').value)`),
      ["0.5", "0.5"],
    );
    await browser.evaluate(`${VIEWERS}[0].querySelector('[data-clip=speed][value="1"]').click()`);
    await browser.evaluate(
      `document.querySelector('.asset-compare .version-entry[data-version="${TWO_TWICE}"] a').click()`,
    );
    await browser.until(
      `${viewsLoaded(2)} && document.querySelector('.compare-model').dataset.model.includes('r${TWO_TWICE}')`,
      "another left version",
    );
    assert.deepEqual(await times(), [1.3, 1.3], "a new view takes the time of the clock");
  });

  test("the second of two clips with one name plays from either side, and is kept", async () => {
    await compare(LAPTOP, `${THREE_CLIPS}-${TWO_TWICE}`);
    const second = `[...${VIEWERS}[1].querySelectorAll('.mv-clips button')][1]`;
    await browser.evaluate(`${second}.click()`);
    await press("toggle", 1);
    assert.equal(await browser.evaluate(`${second}.getAttribute('aria-pressed')`), "true");
    const [left] = await clips();
    assert.equal(left?.clip, null, "the other side has one clip of that name only");
    assert.equal(left?.says, `Version ${THREE_CLIPS} has no other clip walk`);
  });

  test("compare opens with the clip and the time that were on show", async () => {
    await open(LAPTOP, THREE_CLIPS);
    await play("walk");
    await seek(0.46);
    await browser.evaluate("document.querySelector('.version-compare').click()");
    await browser.until(viewsLoaded(2), "both views");
    for (const side of await clips()) {
      assert.equal(side.clip, "walk");
      near(side.at, 0.46);
    }
  });
});
