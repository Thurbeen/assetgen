import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { after, before, describe, test } from "node:test";
import { CLIPS_AT_24_FRAMES, writeRiggedModel } from "../../core/test/mesh/rigged.ts";
import { cube, scratchFolder, writeGlb, writePng } from "../../core/test/mesh/shapes.ts";
import { batch, stage } from "../../core/test/runner/support.ts";
import { decodePng } from "../src/thumbnail.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { answer, emptyProject, fileOf } from "./command-support.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const viewportOf = (name: string) => VIEWPORTS.find((v) => v.name === name) as Viewport;
const DESKTOP = viewportOf("desktop");
const PHONE = viewportOf("phone-360");
const SIDEWAYS = viewportOf("landscape-667");
const DANCER = "desk-robot";
const STILL = "grey-crate";
const NAMES = CLIPS_AT_24_FRAMES.map(({ name }) => name);
const MANY = "tin-soldier";
const NINE = ["stand", "stroll", "camping", "swing", "bow", "startle", "tumble", "drop", "cheer"];
const UNNAMED = "tin-drum";
const LOOPS = "sway";
const ENDS = "topple";
const ENDS_AT = 0.75;
const FRAME = 1 / 24;

const VIEW = "document.querySelector('.turntable-view')";
const LOADED = `${VIEW}?.dataset.loaded === "true"`;
const CLIPS = "[...document.querySelectorAll('.mv-clips button')]";
const clipNamed = (name: string) => `${CLIPS}.find((b) => b.textContent.trim() === ${JSON.stringify(name)})`;
const MARKED = `${CLIPS}.filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.textContent.trim())`;
const labelled = (label: string) => `document.querySelector('.model-viewer [aria-label="${label}"]')`;
const BAR = labelled("Moment in the animation");
const TIME = `Number(${BAR}.value)`;
const pressed = (control: string) => `${control}.getAttribute('aria-pressed') === 'true'`;
const LOOP = labelled("Loop");
const isOnTop = (element: string) =>
  `(() => { const e = ${element}; e?.scrollIntoView({ block: "nearest", inline: "nearest" }); const r = e?.getBoundingClientRect(); return Boolean(r?.width && r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight && e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))); })()`;

describe("the animations of a model", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let dashboard: { server: ChildProcess; base: string };
  let project: string;
  let at: ReturnType<typeof emptyProject>;

  const click = (element: string) => browser.evaluate(`${element}.click()`);
  const open = async (asset: string, viewport = DESKTOP) => {
    await browser.viewport(viewport);
    await browser.open(`${project}/assets?type=3d&asset=${asset}`, LOADED);
  };
  const motion = (value: "reduce" | "no-preference") =>
    browser.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value }] });
  const pause = async () => {
    await click(labelled("Pause"));
    await browser.until(labelled("Play"), "the clip to pause");
  };
  const goTo = (seconds: number) =>
    browser.evaluate(
      `(() => { const bar = ${BAR}; bar.value = ${seconds}; bar.dispatchEvent(new Event('input', { bubbles: true })); })()`,
    );
  const picture = async () => {
    const clip = await browser.evaluate<object>(
      `(() => { const r = document.querySelector('.turntable-view canvas').getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, scale: 1 }; })()`,
    );
    const { data } = (await browser.send("Page.captureScreenshot", { format: "png", clip })) as { data: string };
    const bitmap = decodePng(Buffer.from(data, "base64"));
    assert.ok(bitmap);
    return bitmap;
  };
  type Picture = Awaited<ReturnType<typeof picture>>;
  const changed = (a: Picture, b: Picture) => {
    let count = 0;
    for (let i = 0; i < a.pixels.length; i += a.channels)
      if (
        Math.abs((a.pixels[i] ?? 0) - (b.pixels[i] ?? 0)) + Math.abs((a.pixels[i + 1] ?? 0) - (b.pixels[i + 1] ?? 0)) >
        40
      )
        count += 1;
    return count;
  };
  const MOVED = 300;

  before(async () => {
    at = emptyProject();
    const folder = scratchFolder();
    const still = writePng(folder, "still", 64, 48, (x, y) => [200, x * 4, y * 4, 255]);
    const models = {
      [DANCER]: await writeRiggedModel(folder, CLIPS_AT_24_FRAMES, "dancer"),
      [MANY]: await writeRiggedModel(
        folder,
        NINE.map((name, index) => ({
          ...(CLIPS_AT_24_FRAMES[index % 3] as (typeof CLIPS_AT_24_FRAMES)[number]),
          name,
        })),
        "soldier",
      ),
      [UNNAMED]: await writeRiggedModel(
        folder,
        [{ ...(CLIPS_AT_24_FRAMES[0] as (typeof CLIPS_AT_24_FRAMES)[number]), name: "" }],
        "drum",
      ),
      [STILL]: await writeGlb(folder, "crate", [cube()]),
    };
    const rows = Object.entries(models).map(([id, model]) => ({
      id,
      kind: "prop",
      params: { game: { copies: { "model.glb": model, "still.png": still } } },
    }));
    answer(at, "batch", "add", fileOf("b.json", batch(at.world, "models-1", rows, [stage("game", { gate: "owner" })])));
    answer(at, "batch", "run", "models-1");
    dashboard = await startDashboard(["--config", at.config]);
    project = `${dashboard.base}/p/demo`;
    browser = await Browser.launch(chromium as string, { webgl: true });
    await motion("reduce");
  });

  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  for (const viewport of [DESKTOP, PHONE, SIDEWAYS]) {
    test(`every clip is in the open and one press plays it, at ${viewport.name}`, async () => {
      await open(DANCER, viewport);
      assert.deepEqual(await browser.evaluate(`${CLIPS}.map((b) => b.textContent.trim())`), NAMES);
      assert.deepEqual(await browser.evaluate(MARKED), []);
      assert.equal(await browser.evaluate(`${VIEW}.dataset.drawing`), "false", "nothing plays by itself");
      for (const control of [
        ...NAMES.map(clipNamed),
        ...["Play", "Next frame", "Previous frame", "Loop"].map(labelled),
        BAR,
      ])
        assert.ok(await browser.evaluate(isOnTop(control)), `${control} is on screen`);
      const share = await browser.evaluate<number>(
        "document.querySelector('.mv-stage').getBoundingClientRect().height / innerHeight",
      );
      assert.ok(share > (viewport === PHONE ? 0.4 : 0.6), `the stage is ${share} of the height`);
      const triangles = "document.querySelector('.mv-facts li')";
      assert.ok(
        await browser.evaluate(
          `(() => { const r = ${triangles}.getBoundingClientRect(); const stage = document.querySelector('.mv-stage').getBoundingClientRect(); return r.width > 0 && r.top >= stage.top && r.bottom <= stage.bottom && r.right <= stage.right && ${triangles}.textContent === "24 triangles"; })()`,
        ),
        "the triangle count is on screen",
      );
      const atRest = await picture();
      for (const name of NAMES) {
        await click(clipNamed(name));
        await browser.until(`${TIME} > 0.2`, `${name} to run`);
        assert.deepEqual(await browser.evaluate(MARKED), [name]);
        await pause();
        await goTo(0.4);
        assert.ok(changed(atRest, await picture()) > MOVED, `${name} moves the model`);
      }
    });
  }

  test("nine clips are all seen on a phone without moving their row", async () => {
    await open(MANY, PHONE);
    const outside = await browser.evaluate<string[]>(
      `(() => { const row = document.querySelector('.mv-clips').getBoundingClientRect(); return ${CLIPS}.filter((b) => { const r = b.getBoundingClientRect(); return r.right > row.right + 1 || r.left < row.left - 1; }).map((b) => b.textContent); })()`,
    );
    assert.deepEqual(outside, []);
  });

  test("a clip without a name has the same name on the page and in the commands", async () => {
    await open(UNNAMED);
    const shown = answer(at, "run", "show", UNNAMED) as { models: { animations: string[] }[] };
    assert.deepEqual(await browser.evaluate(`${CLIPS}.map((b) => b.textContent.trim())`), shown.models[0]?.animations);
  });

  test("the loop switched off before the first play stays off", async () => {
    await open(DANCER);
    await click(LOOP);
    await click(labelled("Play"));
    assert.equal(await browser.evaluate(pressed(LOOP)), false);
  });

  test("Space pauses a clip right after it was chosen with the mouse", async () => {
    await open(DANCER);
    await browser.clickAt('.mv-clips button[value="0"]');
    await browser.until(`${TIME} > 0.1`, "the clip to run");
    await browser.key(" ");
    await browser.until(labelled("Play"), "Space to pause the clip");
  });

  test("a model without clips shows nothing for them", async () => {
    await open(STILL);
    assert.equal(await browser.evaluate("document.querySelectorAll('.mv-clips, .mv-moment').length"), 0);
  });

  test("the loop switch starts as the file says, and a clip that ends stays at its end", async () => {
    await open(DANCER);
    await click(clipNamed(ENDS));
    assert.equal(await browser.evaluate(pressed(LOOP)), false);
    await browser.until(labelled("Play"), "the clip to end");
    assert.ok(Math.abs((await browser.evaluate<number>(TIME)) - ENDS_AT) < 0.001);
    const ended = await picture();
    await goTo(0);
    assert.ok(changed(ended, await picture()) > MOVED, "it ended away from where it began");

    await click(labelled("Play"));
    await browser.until(`${TIME} > 0.2`, "the clip to run again");
    await click(clipNamed(LOOPS));
    assert.ok((await browser.evaluate<number>(TIME)) < 0.2, "another clip starts at its beginning");
    assert.equal(await browser.evaluate(pressed(LOOP)), true);
    await browser.until(`${TIME} > 0.8`, "the clip to near its end");
    await browser.until(`${TIME} < 0.5`, "the clip to start over");
    await click(LOOP);
    await browser.until(labelled("Play"), "the clip to end once the loop is off");
    assert.equal(await browser.evaluate(TIME), 1);
  });

  test("a slower speed slows the clip and stays for the next one", async () => {
    await open(DANCER);
    await click(labelled("Quarter speed"));
    await click(clipNamed("hop"));
    const ran = await browser.evaluate<{ clip: number; clock: number }>(
      `new Promise((done) => {
        const [clip, clock] = [${TIME}, performance.now()];
        const look = () => {
          const ran = ${TIME} - clip;
          if (ran < 0.25) requestAnimationFrame(look);
          else done({ clip: ran, clock: (performance.now() - clock) / 1000 });
        };
        look();
      })`,
    );
    assert.ok(ran.clip < ran.clock * 0.4, JSON.stringify(ran));
    await click(clipNamed(LOOPS));
    assert.equal(await browser.evaluate(pressed(labelled("Quarter speed"))), true);
  });

  test("the bar goes to any moment and steps by a frame of the file, by button and by key", async () => {
    await open(DANCER);
    await click(clipNamed(LOOPS));
    await pause();
    await goTo(0.5);
    const near = async (seconds: number, what: string) => {
      const now = await browser.evaluate<number>(TIME);
      assert.ok(Math.abs(now - seconds) < 0.002, `${what}: ${now}, not ${seconds}`);
    };
    await click(labelled("Next frame"));
    await near(0.5 + FRAME, "the next frame");
    await click(labelled("Previous frame"));
    await near(0.5, "the previous frame");
    await browser.evaluate(`${VIEW}.focus()`);
    await browser.key(".");
    await near(0.5 + FRAME, "the full stop key");
    await browser.key(",");
    await near(0.5, "the comma key");
    const facing = await browser.evaluate(`${VIEW}.dataset.azimuth`);
    await browser.evaluate(`${BAR}.focus()`);
    await browser.key("ArrowRight");
    await near(0.5 + FRAME, "an arrow on the bar");
    assert.equal(await browser.evaluate(`${VIEW}.dataset.azimuth`), facing, "an arrow on the bar turns nothing");
    await browser.key(" ");
    await browser.until(labelled("Pause"), "Space on the bar to play");
    await browser.evaluate(`${VIEW}.focus()`);
    await browser.key(" ");
    await browser.until(labelled("Play"), "Space on the model to pause");
    await browser.evaluate(`${clipNamed("hop")}.focus()`);
    await browser.key("Enter");
    await browser.until(`${MARKED}[0] === "hop"`, "Enter on a clip to play it");
  });

  test("a clip moves the model under every look, with the lines and the skeleton, and while it turns", async () => {
    await open(DANCER);
    await click(clipNamed(LOOPS));
    await pause();
    const moves = async (look: string) => {
      await goTo(0);
      const start = await picture();
      await goTo(0.5);
      assert.ok(changed(start, await picture()) > MOVED, `it moves with ${look}`);
    };
    for (const look of ["Texture", "Colours", "No texture", "Mesh only"]) {
      await click(
        `[...document.querySelectorAll('.mv-surface button')].find((b) => b.textContent.trim() === "${look}")`,
      );
      await moves(look);
    }
    await click("document.querySelector('.mv-surface button')");
    await click("document.querySelector('[data-mv=triangleLines]')");
    await click("document.querySelector('[data-mv=bones]')");
    await moves("the lines and the skeleton");
    await click(labelled("Play"));
    const facing = await browser.evaluate(`${VIEW}.dataset.azimuth`);
    await browser.evaluate(`${VIEW}.focus()`);
    await browser.key("ArrowRight");
    await browser.until(`${VIEW}.dataset.azimuth !== "${facing}"`, "the model to turn");
    assert.ok(await browser.evaluate(`Boolean(${labelled("Pause")})`), "the clip plays on");
    await click("document.querySelector('[data-mv=triangleLines]')");
    await click("document.querySelector('[data-mv=bones]')");
  });

  test("the camera stays where it is while a clip plays", async () => {
    await motion("no-preference");
    try {
      await open(DANCER);
      await browser.until(`${VIEW}.dataset.turning === "true"`, "the model to turn by itself");
      await click(clipNamed(LOOPS));
      assert.equal(await browser.evaluate(`${VIEW}.dataset.turning`), "false");
      await click(labelled("Reset the view"));
      assert.equal(await browser.evaluate(`${VIEW}.dataset.turning`), "false", "nor after a reset");
    } finally {
      await motion("reduce");
    }
  });

  test("Review plays the clips too, on a phone and by key", async () => {
    await browser.viewport(PHONE);
    await browser.open(`${project}/review?asset=${DANCER}`, LOADED);
    await click(clipNamed("hop"));
    await browser.until(`${TIME} > 0.2`, "the clip to run in Review");
    await browser.evaluate(`${VIEW}.focus()`);
    await browser.key(" ");
    await browser.until(labelled("Play"), "Space to pause in Review");
    assert.ok(await browser.evaluate(isOnTop(BAR)));
    await browser.evaluate("document.activeElement.blur()");
    await browser.key(" ");
    await browser.until(labelled("Pause"), "Space to play with nothing focused");
    await browser.evaluate(`${BAR}.focus()`);
    await browser.key("r");
    await browser.until("document.activeElement.matches('.inbox-detail textarea')", "R to open the note from the bar");
  });

  test("the list counts the clips of a model, and the commands name them", async () => {
    await browser.viewport(DESKTOP);
    const chips = (asset: string) => `document.querySelector('[data-asset="${asset}"] .asset-chips')?.textContent`;
    await browser.open(`${project}/assets?type=3d`, chips(DANCER));
    assert.match(await browser.evaluate<string>(chips(DANCER)), /3 animations/);
    assert.doesNotMatch(await browser.evaluate<string>(chips(STILL)), /animation/);

    const listed = answer(at, "asset", "list", "--type", "3d") as { assets: { asset: string; animations: string[] }[] };
    assert.deepEqual(
      listed.assets.map(({ asset, animations }) => [asset, animations]),
      [
        [DANCER, NAMES],
        [STILL, []],
        [UNNAMED, ["clip 1"]],
        [MANY, NINE],
      ],
    );
    const shown = answer(at, "run", "show", DANCER) as { models: { animations: string[] }[] };
    assert.deepEqual(shown.models[0]?.animations, NAMES);
  });
});
