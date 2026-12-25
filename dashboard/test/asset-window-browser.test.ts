import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { statSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { writeCubeUsedTwice, writeRiggedModel } from "../../core/test/mesh/rigged.ts";
import { cube, scratchFolder, writeGlb, writePng } from "../../core/test/mesh/shapes.ts";
import { batch, stage } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { answer, emptyProject, fileOf } from "./command-support.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const viewportOf = (name: string) => VIEWPORTS.find((v) => v.name === name) as Viewport;
const DESKTOP = viewportOf("desktop");
const PHONE = viewportOf("phone-360");
const PICTURES = Array.from({ length: 30 }, (_, n) => `poster-${String(n).padStart(2, "0")}`);
const MIDDLE = PICTURES[20] as string;
const RIGGED = "desk-robot";
const TWICE = "twin-crates";
const SPOILT = "worn-crate";

const ASSET = "document.querySelector('.asset-view')";
const TILE = "document.querySelector('.asset-tile img')";
const PICTURE = `${ASSET}?.querySelector('.asset-hero img')`;
const LOADED = "document.querySelector('.turntable-view')?.dataset.loaded === 'true'";
const NAME = `${ASSET}?.querySelector('h2')?.textContent`;
const FACTS = "[...document.querySelectorAll('.mv-facts li')].map((fact) => fact.textContent)";
const PRESSED = `[...document.querySelectorAll('.mv-surface button')].find((b) => b.getAttribute('aria-pressed') === 'true')?.textContent`;
const labelled = (label: string) => `document.querySelector('.asset-view [aria-label^="${label}"]')`;
const isOnTop = (element: string) =>
  `(() => { const e = ${element}; const r = e?.getBoundingClientRect(); return Boolean(r?.width && r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight && e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))); })()`;

describe("Assets: an opened asset gets the whole window", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let dashboard: { server: ChildProcess; base: string };
  let assets: string;
  let store: string;

  const click = (element: string) => browser.evaluate(`${element}.click()`);

  before(async () => {
    const at = emptyProject();
    const folder = scratchFolder();
    const still = writePng(folder, "still", 64, 48, (x, y) => [200, x * 4, y * 4, 255]);
    const files = {
      [RIGGED]: await writeRiggedModel(folder),
      [TWICE]: await writeCubeUsedTwice(folder),
      [SPOILT]: await writeGlb(folder, "spoilt", [{ ...cube(), baseColourPng: new Uint8Array(64) }]),
    };
    const models = Object.entries(files).map(([id, model]) => ({
      id,
      kind: "prop",
      params: { game: { copies: { "model.glb": model, "still.png": still } } },
    }));
    const pictures = PICTURES.map((id) => ({
      id,
      kind: "poster",
      params: { concept: { copies: { "concept.png": still } } },
    }));
    for (const [id, rows, name] of [
      ["models-1", models, "game"],
      ["pictures-1", pictures, "concept"],
    ] as const) {
      answer(at, "batch", "add", fileOf("b.json", batch(at.world, id, rows, [stage(name, { gate: "owner" })])));
      answer(at, "batch", "run", id);
    }
    store = at.world.store;
    dashboard = await startDashboard(["--config", at.config]);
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

  for (const viewport of [DESKTOP, PHONE]) {
    const openFromTheList = async () => {
      await browser.viewport(viewport);
      await browser.open(assets, TILE);
      await browser.evaluate("scrollTo(0, 600)");
      await browser.until("scrollY > 0", "the list to scroll");
      const scrolled = await browser.evaluate<number>("scrollY");
      await click(`document.querySelector('.asset-tile[data-asset="${MIDDLE}"]')`);
      await browser.until(PICTURE, "the opened asset");
      return scrolled;
    };

    for (const [what, query, ready, stage] of [
      ["a picture", `?asset=${MIDDLE}`, PICTURE, ".asset-lit"],
      ["a model", `?type=3d&asset=${RIGGED}`, LOADED, ".mv-stage"],
    ] as const)
      test(`${what} opens over the whole window from its address, at ${viewport.name}`, async () => {
        await browser.viewport(viewport);
        await browser.open(`${assets}${query}`, ready);
        const shown = await browser.evaluate<{
          window: number[];
          share: number;
          wide: number;
          sideways: boolean;
        }>(`(() => {
          const r = ${ASSET}.getBoundingClientRect();
          const s = document.querySelector('${stage}').getBoundingClientRect();
          return { window: [r.left, r.top, innerWidth - r.right, innerHeight - r.bottom], share: s.height / innerHeight, wide: s.width / innerWidth, sideways: document.documentElement.scrollWidth > innerWidth };
        })()`);
        assert.deepEqual(shown.window, [0, 0, 0, 0]);
        assert.ok(shown.share > (viewport === PHONE ? 0.4 : 0.6), `the stage is ${shown.share} of the height`);
        assert.ok(shown.wide > 0.9, `the stage is ${shown.wide} of the width`);
        assert.equal(shown.sideways, false);
        for (const label of ["Close", "Next asset", "Previous asset", "Details"])
          assert.ok(await browser.evaluate(isOnTop(labelled(label))), `${label} is on screen`);
      });

    test(`Escape, Close and Back return to the list at the same place, at ${viewport.name}`, async () => {
      for (const [way, leave] of [
        ["Escape", () => browser.key("Escape")],
        ["Close", () => click(labelled("Close"))],
        ["Back", () => browser.evaluate("history.back()")],
      ] as const) {
        const scrolled = await openFromTheList();
        await click(labelled("Next asset"));
        await browser.until(`${NAME} === "${PICTURES[21]}"`, "the next asset");
        await leave();
        await browser.until(`!${ASSET}`, `${way} to return to the list`);
        await browser.until(`scrollY === ${scrolled}`, `${way} to keep the place in the list`);
        assert.equal(await browser.evaluate("document.activeElement.dataset.asset"), PICTURES[21], way);
        assert.equal(await browser.evaluate("document.querySelector('.assets-grid').inert"), false);
      }
    });

    test(`next and previous follow the list, by button and by key, at ${viewport.name}`, async () => {
      await browser.viewport(viewport);
      await browser.open(`${assets}?asset=${PICTURES[0]}`, PICTURE);
      assert.equal(await browser.evaluate(`${labelled("Previous asset")}.disabled`), true);
      await click(labelled("Next asset"));
      await browser.until(`${NAME} === "${PICTURES[1]}"`, "the next asset");
      assert.equal(await browser.evaluate("new URL(location).searchParams.get('asset')"), PICTURES[1]);
      await browser.key("j");
      await browser.until(`${NAME} === "${PICTURES[2]}"`, "j to go on");
      await browser.key("k");
      await browser.until(`${NAME} === "${PICTURES[1]}"`, "k to go back");
      await browser.key("ArrowLeft");
      await browser.until(`${NAME} === "${PICTURES[0]}"`, "the arrow to go back");
    });

    test(`Details holds the stages, rounds, prompt and commands, and hides again, at ${viewport.name}`, async () => {
      await browser.viewport(viewport);
      await browser.open(`${assets}?asset=${MIDDLE}`, PICTURE);
      const details = "document.querySelector('.asset-details')";
      await browser.until("document.querySelector('.asset-details .asset-rounds')", "the rounds");
      assert.equal(await browser.evaluate(`${details}.getBoundingClientRect().width`), 0);
      await click(labelled("Details"));
      const held = await browser.evaluate<Record<string, boolean>>(`(() => {
        const has = (selector) => Boolean(${details}.querySelector(selector)?.getBoundingClientRect().width);
        return { stages: has('.asset-stages'), rounds: has('.asset-rounds'), commands: has('.agents-fold') };
      })()`);
      assert.deepEqual(held, { stages: true, rounds: true, commands: true });
      await click("document.querySelector('.asset-details [data-stage=\"concept\"]')");
      await browser.until(`${details}.querySelector('.provenance')?.getBoundingClientRect().width`, "the prompt");
      if (viewport === DESKTOP)
        assert.ok(
          await browser.evaluate(
            `document.querySelector('.asset-lit').getBoundingClientRect().right <= ${details}.getBoundingClientRect().left`,
          ),
          "the details lie beside the picture",
        );
      await click(labelled("Details"));
      assert.equal(await browser.evaluate(`${details}.getBoundingClientRect().width`), 0);
    });

    test(`an older address that names a stage opens on that stage, at ${viewport.name}`, async () => {
      await browser.viewport(viewport);
      await browser.open(
        `${assets}?asset=${MIDDLE}&stage=batch-a`,
        "document.querySelector('.asset-step .stage-file')",
      );
      assert.ok(await browser.evaluate("document.querySelector('.asset-step').getBoundingClientRect().width > 0"));
    });

    test(`a model lists what its file holds, and says what it does not, at ${viewport.name}`, async () => {
      await browser.viewport(viewport);
      const sizeOf = (asset: string) =>
        `File of ${(statSync(join(store, asset, "game", "r1", "model.glb")).size / 1000).toFixed(1)} kB`;
      await browser.open(`${assets}?type=3d&asset=${RIGGED}`, LOADED);
      assert.deepEqual(await browser.evaluate(FACTS), [
        "24 triangles",
        "48 vertices",
        "2 meshes",
        "2 materials",
        "1 texture, 64 × 32 px",
        "2 bones",
        "1 animation",
        "5 × 2 × 2 m, wide × high × deep",
        sizeOf(RIGGED),
      ]);
      assert.ok(
        await browser.evaluate(
          "[...document.querySelectorAll('.mv-facts li')].every((fact) => { const r = fact.getBoundingClientRect(); return r.width > 0 && r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth; })",
        ),
        "all on screen without opening a menu",
      );
      await browser.open(`${assets}?type=3d&asset=${TWICE}`, LOADED);
      assert.deepEqual(await browser.evaluate(FACTS), [
        "24 triangles",
        "48 vertices",
        "2 meshes",
        "No materials",
        "No textures",
        "No bones",
        "No animations",
        "2.83 × 6 × 2.83 m, wide × high × deep",
        sizeOf(TWICE),
      ]);
    });

    test(`the mesh shows alone by a click and by a key, and stays for the next model, at ${viewport.name}`, async () => {
      await browser.viewport(viewport);
      await browser.open(`${assets}?type=3d&asset=${RIGGED}`, LOADED);
      const labels = await browser.evaluate(
        "[...document.querySelectorAll('.mv-surface button')].map((b) => b.textContent)",
      );
      assert.deepEqual(labels, ["Texture", "Colours", "No texture", "Mesh only"]);
      await click("[...document.querySelectorAll('.mv-surface button')].at(-1)");
      assert.equal(await browser.evaluate(PRESSED), "Mesh only");
      await browser.key("1");
      assert.equal(await browser.evaluate(PRESSED), "Texture");
      await browser.key("4");
      assert.equal(await browser.evaluate(PRESSED), "Mesh only");
      await click(labelled("Next asset"));
      await browser.until(`${NAME} === "${TWICE}" && ${LOADED}`, "the next model");
      assert.equal(await browser.evaluate(PRESSED), "Mesh only");
      await browser.key("1");
    });
  }

  const FOCUSED_IN = "Boolean(document.activeElement.closest('.asset-view'))";

  for (const viewport of [DESKTOP, PHONE])
    test(`an asset that waits for a decision links to it without opening the details, at ${viewport.name}`, async () => {
      await browser.viewport(viewport);
      await browser.open(`${assets}?asset=${MIDDLE}`, PICTURE);
      const link = "document.querySelector('.asset-bar a[href*=review]')";
      await browser.until(link, "the link to Review");
      assert.ok(await browser.evaluate(isOnTop(link)));
      await click(link);
      await browser.until(
        "location.pathname.endsWith('/review') && document.querySelector('.rv-decide')",
        "the decision",
      );
      assert.equal(await browser.evaluate("new URL(location).searchParams.get('asset')"), MIDDLE);
    });

  test("the bar names the version and the title of its batch, and no round", async () => {
    await browser.viewport(DESKTOP);
    await browser.open(`${assets}?asset=${MIDDLE}`, PICTURE);
    const kind = "document.querySelector('.asset-bar .meta .note')";
    await browser.until(kind, "the kind of the asset");
    await browser.until(`${kind}.textContent.includes("Version")`, "the version");
    assert.equal(await browser.evaluate(`${kind}.textContent`), "poster · Version 1 · Concept for 30 assets");
  });

  test("an address that opens no asset leaves the page usable", async () => {
    await browser.viewport(DESKTOP);
    const empty = emptyProject();
    const other = await startDashboard(["--config", empty.config]);
    try {
      await browser.open(`${other.base}/p/demo/assets?asset=nothing`, "document.querySelector('.main .empty-state')");
      assert.equal(await browser.evaluate("document.querySelectorAll('[inert]').length"), 0);
    } finally {
      other.server.kill();
    }
  });

  test("the keys go on after a part is hidden, and key 5 leaves the switch alone while only the mesh shows", async () => {
    await browser.open(`${assets}?type=3d&asset=${RIGGED}`, LOADED);
    const lines = "document.querySelector('[data-mv=triangleLines]')";
    await browser.key("4");
    await browser.key("5");
    await browser.key("1");
    assert.equal(await browser.evaluate(`${lines}.getAttribute('aria-pressed')`), "false");
    await click("document.querySelector('.mv-more summary')");
    await browser.evaluate(
      "(() => { const part = document.querySelector('.mv-part input'); part.focus(); part.click(); })()",
    );
    await browser.key("j");
    await browser.until(`${NAME} === "${TWICE}"`, "the next asset");
    await browser.evaluate("document.querySelector('.mv-more summary')?.click()");
  });

  test("the focus is in the asset after a direct link, and stays on Next after it is pressed", async () => {
    await browser.open(`${assets}?asset=${PICTURES[0]}`, PICTURE);
    assert.ok(await browser.evaluate(FOCUSED_IN), "after a direct link");
    await browser.evaluate(`${labelled("Next asset")}.focus()`);
    await browser.key("Enter");
    await browser.until(`${NAME} === "${PICTURES[1]}"`, "the next asset");
    assert.equal(await browser.evaluate("document.activeElement.dataset.go"), "next");
  });

  test("closing twice at once goes back to the list only", async () => {
    await browser.open(`${dashboard.base}/p/demo/pipeline`, "document.querySelector('#side a[href$=\"/assets\"]')");
    await click("document.querySelector('#side a[href$=\"/assets\"]')");
    await browser.until(TILE, "the list");
    await click(`document.querySelector('.asset-tile[data-asset="${PICTURES[0]}"]')`);
    await browser.until(PICTURE, "the asset");
    await browser.evaluate(
      "(() => { const close = document.querySelector('.asset-view .crumb a'); close.click(); close.click(); })()",
    );
    await browser.until(`!${ASSET}`, "the list again");
    await browser.evaluate("new Promise((done) => setTimeout(done, 300))");
    assert.ok(await browser.evaluate("location.pathname.endsWith('/assets')"));
  });

  test("a texture that cannot be read is said, not left out", async () => {
    await browser.open(`${assets}?type=3d&asset=${SPOILT}`, LOADED);
    assert.equal((await browser.evaluate<string[]>(FACTS))[4], "1 texture that cannot be read");
  });

  test("on a phone held sideways every view has its whole name", async () => {
    await browser.viewport(viewportOf("landscape-667"));
    await browser.open(`${assets}?type=3d&asset=${RIGGED}`, LOADED);
    assert.ok(
      await browser.evaluate(
        "[...document.querySelectorAll('.mv-surface button')].every((view) => view.getBoundingClientRect().right <= document.querySelector('.mv-tools').getBoundingClientRect().right)",
      ),
    );
    await browser.viewport(DESKTOP);
  });
});
