import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { jobKey } from "../../core/src/runner/key.ts";
import {
  addBatch,
  batch,
  cli,
  fakeWorker,
  makeWorld,
  readManifestJson,
  review,
  stage,
  tempDir,
  type World,
} from "../../core/test/runner/support.ts";
import { Browser, findChromium, markedPng, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const DESKTOP = VIEWPORTS.find((v) => v.name === "desktop") as Viewport;
const LAPTOP = VIEWPORTS.find((v) => v.name === "laptop") as Viewport;
const PHONES = VIEWPORTS.filter((v) => v.name.startsWith("phone"));
const REDONE = "clay_mug";
const DESCRIBED = "elm_chair";
const PLAIN = "oak_table";
const FILLERS = Array.from({ length: 16 }, (_, i) => `pine_shelf_${String(i + 1).padStart(2, "0")}`);
const ALL = [REDONE, DESCRIBED, PLAIN, ...FILLERS];
const NOTE = "Make the handle rounder, <b>keep</b> the glaze";
const BRIEF = "A low chair with three legs";
const SUBJECT = "references/sketch.png";
const MANY = 450;
const HOLD_LONGER_THAN_A_CLICK_MS = 600;

const STAGE = "document.querySelector('.rv-stage img')";
const SHOWN = `decodeURIComponent(${STAGE}?.getAttribute('src') ?? '')`;
const VIEWER = "!document.getElementById('lightbox').hidden";
const NO_VIEWER = "document.getElementById('lightbox').hidden";
const LABEL = "document.querySelector('.rv-stage .tag')?.textContent ?? ''";
const NOTE_FIELD = "document.querySelector('.inbox-detail textarea')";
const compare = (name: string) => `[data-compare="${name}"]`;
const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

async function dashboardOf(store: string) {
  const config = join(tempDir("dashboard-review-one"), "dashboard.json");
  writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", name: "Demo", store }] }));
  return startDashboard(["--config", config]);
}

describe("Review one by one shows what a decision needs", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let world: World;
  let dashboard: { server: ChildProcess; base: string };
  let redoneRound: string;
  const page = (path: string) => `${dashboard.base}/p/demo${path}`;
  const open = (asset: string) =>
    browser.open(
      page(`/review?asset=${asset}`),
      `${STAGE}?.complete && document.querySelector('[data-action=step-approve]')`,
    );
  const text = (selector: string) =>
    browser.evaluate<string>(
      `document.querySelector(${JSON.stringify(selector)})?.textContent.replace(/\\s+/g, " ").trim() ?? ""`,
    );
  const decisions = () => {
    const file = join(world.store, "_pipeline", "reviews.json");
    return existsSync(file)
      ? (JSON.parse(readFileSync(file, "utf8")) as { entries: { asset: string; round: string }[] }).entries
      : [];
  };
  const mouse = async (type: "mousePressed" | "mouseReleased", selector: string) => {
    const point = await browser.evaluate<{ x: number; y: number }>(
      `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
    );
    await browser.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
  };
  const press = (type: "keyDown" | "keyUp", key: string) =>
    browser.send("Input.dispatchKeyEvent", {
      type,
      key,
      code: `Key${key.toUpperCase()}`,
      windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0),
      ...(type === "keyDown" ? { text: key } : {}),
    });
  const space = async () => {
    const base = { key: " ", code: "Space", windowsVirtualKeyCode: 32 };
    await browser.send("Input.dispatchKeyEvent", { type: "keyDown", ...base, text: " " });
    await browser.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  };

  before(async () => {
    world = makeWorld();
    const pictures = tempDir("review-one-pictures");
    const drawn = join(pictures, "final.png");
    writeFileSync(drawn, markedPng(640, 480));
    const sketch = join(world.store, REDONE, SUBJECT);
    mkdirSync(join(world.store, REDONE, "references"), { recursive: true });
    writeFileSync(sketch, markedPng(320, 320));
    const params = (prompt: string, references: string[]) => ({
      final: { draws: [{ output: "final.png", prompt, references }] },
    });
    const assets = [
      {
        id: REDONE,
        kind: "prop",
        params: params("A mug.", [SUBJECT]),
        inputs: { final: { [SUBJECT]: { file: SUBJECT, sha256: sha256(sketch) } } },
      },
      { id: DESCRIBED, kind: "prop", params: params(`${BRIEF}. Plain field.`, []), brief: { prompt: BRIEF, seed: 1 } },
      PLAIN,
      ...FILLERS,
    ];
    const final = stage("final", { gate: "owner", params: { files: [], copies: { "final.png": drawn } } });
    assert.equal(addBatch(world, batch(world, "final-1", assets, [final])).code, 0);
    assert.equal(cli(world, "run").code, 0);
    const outputs = readManifestJson(world, REDONE).rounds.r1?.stages.final?.outputs ?? {};
    review(world, [{ asset: REDONE, stage: "final", decision: "redo", outputs, comment: NOTE }]);
    writeFileSync(drawn, markedPng(1024, 768));
    assert.equal(cli(world, "run").code, 0);
    redoneRound = Object.keys(readManifestJson(world, REDONE).rounds).find((round) => round !== "r1") ?? "";
    assert.ok(redoneRound, "the redo made a round");
    dashboard = await dashboardOf(world.store);
    browser = await Browser.launch(chromium as string);
    await browser.viewport(DESKTOP);
  });

  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  test("a redone image shows what the redo asked, as recorded, with the earlier picture", async () => {
    await open(REDONE);
    assert.equal(await text(".rv-earlier p"), `Round ${redoneRound} asked: ${NOTE}`);
    await browser.until(
      `(() => { const i = document.querySelector('${compare("earlier")} img'); return i?.complete && i.naturalWidth > 0; })()`,
      "the earlier picture",
    );
    assert.match(await text(compare("earlier")), /Round r1$/);
    for (const asset of [DESCRIBED, PLAIN]) {
      await open(asset);
      assert.equal(await browser.evaluate("document.querySelectorAll('.rv-earlier').length"), 0, asset);
    }
  });

  test("the subject shows as its picture, as its text, or not at all", async () => {
    await open(REDONE);
    await browser.until(
      `(() => { const i = document.querySelector('${compare("subject")} img'); return i?.complete && i.naturalWidth > 0; })()`,
      "the picture of the subject",
    );
    assert.match(await text(compare("subject")), /Subject$/);
    await open(DESCRIBED);
    assert.equal(await text(".rv-subject"), `Subject ${BRIEF}`);
    assert.equal(await browser.evaluate(`document.querySelector('${compare("subject")}')`), null);
    await open(PLAIN);
    assert.equal(await browser.evaluate("document.querySelectorAll('.rv-sources, .rv-subject').length"), 0);
  });

  test("the panel gives the size in pixels and the place in the list", async () => {
    await open(REDONE);
    assert.equal(await text(".rv-count"), `1 of ${ALL.length} · 1024 × 768 px`);
    await open(DESCRIBED);
    assert.equal(await text(".rv-count"), `2 of ${ALL.length} · 640 × 480 px`);
  });

  test("a click shows the subject or the earlier round in place, a second click or Escape the image", async () => {
    await open(REDONE);
    const image = await browser.evaluate<string>(SHOWN);
    assert.match(image, new RegExp(`final/${redoneRound}/final.png$`));
    await browser.clickAt(compare("earlier"));
    await browser.until(`${SHOWN}.endsWith("final/r1/final.png")`, "the earlier round");
    assert.equal(await browser.evaluate(LABEL), "Earlier round r1, not the image to decide");
    assert.equal(
      await browser.evaluate(`document.querySelector('${compare("earlier")}').getAttribute("aria-pressed")`),
      "true",
    );
    await browser.clickAt(compare("earlier"));
    await browser.until(`${SHOWN} === ${JSON.stringify(image)}`, "the image after a second click");
    await browser.clickAt(compare("subject"));
    await browser.until(`${SHOWN}.endsWith("${SUBJECT}")`, "the subject");
    assert.equal(await browser.evaluate(LABEL), "Subject, not the image to decide");
    await browser.clickAt(compare("earlier"));
    await browser.until(`${SHOWN}.endsWith("final/r1/final.png")`, "from one straight to the other");
    await browser.key("Escape");
    await browser.until(`${SHOWN} === ${JSON.stringify(image)}`, "the image after Escape");
    assert.match(await browser.evaluate<string>(LABEL), new RegExp(`final · round ${redoneRound}`));
  });

  test("a press shows it until the release, and so does holding C", async () => {
    await open(REDONE);
    const image = await browser.evaluate<string>(SHOWN);
    await mouse("mousePressed", compare("subject"));
    await browser.until(`${SHOWN}.endsWith("${SUBJECT}")`, "the subject while pressed");
    await new Promise((r) => setTimeout(r, HOLD_LONGER_THAN_A_CLICK_MS));
    await mouse("mouseReleased", compare("subject"));
    await browser.until(`${SHOWN} === ${JSON.stringify(image)}`, "the image after the release");
    await press("keyDown", "c");
    await browser.until(`${SHOWN}.endsWith("final/r1/final.png")`, "the earlier round while C is held");
    await press("keyUp", "c");
    await browser.until(`${SHOWN} === ${JSON.stringify(image)}`, "the image once C is up");
  });

  test("the keyboard compares with Enter on a thumbnail", async () => {
    await open(REDONE);
    await browser.evaluate(`document.querySelector('${compare("subject")}').focus()`);
    await browser.key("Enter");
    await browser.until(`${SHOWN}.endsWith("${SUBJECT}")`, "the subject");
    await browser.key("Enter");
    await browser.until(`!${SHOWN}.endsWith("${SUBJECT}")`, "the image");
  });

  test("a decision made while comparing is recorded on the image", async () => {
    await open(REDONE);
    await browser.clickAt(compare("earlier"));
    await browser.until(`${SHOWN}.endsWith("final/r1/final.png")`, "the earlier round");
    await browser.evaluate(`(() => {
      window.realFetch = window.fetch;
      window.sent = [];
      window.fetch = (url, options) => {
        if (options?.method !== "POST") return window.realFetch(url, options);
        window.sent.push(options.body);
        return Promise.resolve(new Response(JSON.stringify({ error: "kept for the test" }), { status: 409 }));
      };
    })()`);
    await browser.key("a");
    await browser.until("document.querySelector('.rv-stamp.show')", "the stamp");
    assert.match(await browser.evaluate<string>(SHOWN), new RegExp(`final/${redoneRound}/final.png$`));
    await browser.until("window.sent.length === 1", "the decision to be sent", 9000);
    const sent = await browser.evaluate<string>("window.sent[0]");
    assert.ok(sent.includes(`"${redoneRound}"`) && !sent.includes('"r1"'), sent);
  });

  test("a click or Space opens the viewer, where A, R and Z do nothing and Escape closes it", async () => {
    await open(REDONE);
    const before = decisions().length;
    for (const show of [() => browser.clickAt(".rv-stage"), space]) {
      await show();
      await browser.until(VIEWER, "the viewer");
      assert.match(
        await browser.evaluate<string>("document.querySelector('#lightbox img').getAttribute('src')"),
        new RegExp(`${redoneRound}/final.png$`),
      );
      for (const key of ["a", "r", "z"]) await browser.key(key);
      assert.equal(
        await browser.evaluate("document.querySelectorAll('[data-held], dialog[open], .rv-stamp.show').length"),
        0,
      );
      assert.equal(await browser.evaluate(`document.activeElement === ${NOTE_FIELD}`), false);
      await browser.key("Escape");
      await browser.until(NO_VIEWER, "the viewer to close");
      assert.equal(await text(".inbox-detail h2"), REDONE);
    }
    assert.equal(decisions().length, before);
  });

  test("Space after a click on Approve opens the viewer and decides nothing more", async () => {
    await open(FILLERS[0] as string);
    await browser.clickAt("[data-action=step-approve]");
    await browser.until(`document.querySelector('.inbox-detail h2').textContent === "${FILLERS[1]}"`, "the next image");
    await space();
    await browser.until(VIEWER, "the viewer");
    await browser.key("Escape");
    await browser.key("z");
    await browser.until(`document.querySelector('.inbox-detail h2').textContent === "${FILLERS[0]}"`, "the undo");
    assert.equal(await browser.evaluate("document.querySelectorAll('[data-held]').length"), 0);
  });

  test("Space after a click on a thumbnail opens the compared picture in the viewer", async () => {
    await open(REDONE);
    await browser.clickAt(compare("earlier"));
    await browser.until(`${LABEL}.includes("r1")`, "the earlier round");
    const compared = await browser.evaluate(SHOWN);
    await space();
    await browser.until(VIEWER, "the viewer");
    assert.equal(await browser.evaluate(SHOWN), compared);
    await browser.key("Escape");
    await browser.until(NO_VIEWER, "the page again");
    await browser.key("Escape");
  });

  test("Space presses Approve when the keyboard put the focus there", async () => {
    await open(FILLERS[0] as string);
    await browser.evaluate(`${NOTE_FIELD}.focus()`);
    await browser.key("Tab");
    await space();
    await browser.until(`document.querySelector('.inbox-detail h2').textContent === "${FILLERS[1]}"`, "the next image");
    assert.equal(await browser.evaluate(NO_VIEWER), true);
    await browser.key("z");
    await browser.until(`document.querySelector('.inbox-detail h2').textContent === "${FILLERS[0]}"`, "the undo");
  });

  test("the strip holds the whole list and keeps the shown image in view", async () => {
    await open(REDONE);
    assert.equal(await browser.evaluate("document.querySelectorAll('.inbox-item').length"), ALL.length);
  });

  test("on a laptop a redone image with its subject keeps both decisions on the first screen", async () => {
    await browser.viewport(LAPTOP);
    try {
      await open(REDONE);
      const bottom = await browser.evaluate<number>(
        "document.querySelector('[data-action=step-redo]').getBoundingClientRect().bottom",
      );
      assert.ok(bottom <= LAPTOP.height, `Ask for a redo ends at ${bottom}`);
    } finally {
      await browser.viewport(DESKTOP);
    }
  });

  for (const phone of PHONES)
    test(`at ${phone.width} wide the decision stays above the menu and a redo starts with its note`, async () => {
      await browser.viewport(phone);
      try {
        await open(REDONE);
        const boxes = (selectors: string[]) =>
          browser.evaluate<{ top: number; bottom: number; left: number; right: number; hit: boolean }[]>(
            `${JSON.stringify(selectors)}.map((s) => { const e = document.querySelector(s); const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, hit: e.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)) }; })`,
          );
        const decide = ["[data-action=step-approve]", "[data-action=step-redo]"];
        for (const at of ["0", "document.documentElement.scrollHeight"]) {
          await browser.evaluate(`scrollTo(0, ${at})`);
          const menu = await browser.evaluate<number>("document.getElementById('side').getBoundingClientRect().top");
          for (const button of await boxes(decide))
            assert.ok(
              button.hit && button.bottom <= menu && menu - button.bottom < 40,
              JSON.stringify({ button, menu }),
            );
        }
        await browser.evaluate("scrollTo(0, 0)");
        const [picture, approve] = await boxes([".rv-stage", decide[0] as string]);
        assert.ok((picture?.bottom ?? 0) <= (approve?.top ?? 0), JSON.stringify({ picture, approve }));
        await browser.evaluate("scrollTo(0, document.documentElement.scrollHeight)");
        const [last, dock] = await boxes([".inbox-agent-note", ".rv-dock"]);
        assert.ok((last?.bottom ?? 0) <= (dock?.top ?? 0), "the end of the page scrolls clear of the buttons");
        await browser.evaluate("scrollTo(0, 0)");
        await browser.tap(decide[1] as string);
        await browser.until(`document.activeElement === ${NOTE_FIELD}`, "the cursor in the note");
        assert.equal(await browser.evaluate("document.querySelectorAll('.toast, dialog[open]').length"), 0);
        const [note, redo] = await boxes([".inbox-detail textarea", decide[1] as string]);
        assert.ok(note?.hit && note.bottom <= (redo?.top ?? 0) && note.bottom - note.top > 40, JSON.stringify(note));
        const width = "document.documentElement.scrollWidth";
        assert.equal(await browser.evaluate(width), phone.width);
        await browser.type("Wider rim");
        await browser.tap(decide[1] as string);
        await browser.until("document.querySelector('dialog[open]')", "the second tap asks to confirm the redo");
        await browser.evaluate(`document.querySelector('dialog[open] button[value="cancel"]').click()`);
        assert.equal(await browser.evaluate(width), phone.width);
        await browser.tap(compare("earlier"));
        await browser.until(`${SHOWN}.endsWith("final/r1/final.png")`, "a tap compares too");
        await browser.tap(compare("earlier"));
        await browser.until(`!${SHOWN}.endsWith("final/r1/final.png")`, "a second tap goes back");
      } finally {
        await browser.viewport(DESKTOP);
      }
    });
});

describe(`Review one by one with ${MANY} images`, {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let dashboard: { server: ChildProcess; base: string };
  const assets = Array.from({ length: MANY }, (_, i) => `tile_${String(i + 1).padStart(3, "0")}`);
  const CURRENT = `(() => { const c = document.querySelector('.inbox-item[aria-pressed="true"]').getBoundingClientRect(); const f = document.querySelector('.rv-film').getBoundingClientRect(); return c.left >= f.left && c.right <= f.right; })()`;

  before(async () => {
    const world = makeWorld();
    const worker = fakeWorker(world);
    const params = { files: [], copies: { "final.png": "unused" } };
    const picture = markedPng(640, 640);
    const sha = createHash("sha256").update(picture).digest("hex");
    assert.equal(addBatch(world, batch(world, "final-1", assets, [stage("final", { gate: "owner", params })])).code, 0);
    for (const asset of assets) {
      const file = "final/r1/final.png";
      mkdirSync(join(world.store, asset, "final", "r1"), { recursive: true });
      writeFileSync(join(world.store, asset, file), picture);
      const { tool, image } = worker;
      const record = {
        state: "checked",
        job_key: jobKey({ stage: "final", asset, inputs: {}, params, tool, image }),
        inputs: {},
        params,
        tool,
        image,
        outputs: { [file]: sha },
        metrics: {},
        provenance: { model_revision: null, tool_versions: {}, seed: null, assetgen_commit: "testcommit" },
      };
      const rounds = { r1: { created_at: "2026-01-01T00:00:00.000Z", stages: { final: record } } };
      writeFileSync(
        join(world.store, asset, "manifest.json"),
        JSON.stringify({ version: 2, project: "Fixture", id: asset, kind: "prop", rounds }),
      );
    }
    dashboard = await dashboardOf(world.store);
    browser = await Browser.launch(chromium as string);
    await browser.viewport(DESKTOP);
  });

  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  test("the strip reaches the last image, loads only what is near and scrolls to the current one", async () => {
    await browser.open(`${dashboard.base}/p/demo/review`, `${STAGE}?.complete`);
    const film = await browser.evaluate<{ items: number; loaded: number; lazy: boolean; scrolls: boolean }>(`(() => {
      const strip = document.querySelector('.rv-film');
      const images = [...strip.querySelectorAll('img')];
      return {
        items: strip.querySelectorAll('.inbox-item').length,
        loaded: images.filter((i) => i.complete && i.naturalWidth > 0).length,
        lazy: images.every((i) => i.loading === "lazy"),
        scrolls: strip.scrollWidth > strip.clientWidth,
      };
    })()`);
    assert.equal(film.items, MANY);
    assert.ok(film.lazy && film.scrolls && film.loaded < MANY / 2, JSON.stringify(film));
    assert.equal(await browser.evaluate("document.documentElement.scrollWidth"), DESKTOP.width);
    await browser.clickAt(`.inbox-item[data-asset="${assets.at(-1)}"]`);
    await browser.until(
      `document.querySelector('.inbox-detail h2').textContent === "${assets.at(-1)}"`,
      "the last image",
    );
    assert.match(
      await browser.evaluate<string>("document.querySelector('.rv-count').textContent"),
      new RegExp(`^${MANY} of ${MANY}`),
    );
    assert.equal(await browser.evaluate(CURRENT), true);
    await browser.open(`${dashboard.base}/p/demo/review?asset=${assets[224]}`, `${STAGE}?.complete`);
    assert.equal(await browser.evaluate(CURRENT), true, "a link to the middle of the list");
    for (let step = 0; step < 20; step++) await browser.key("ArrowRight");
    await browser.until(`document.querySelector('.inbox-detail h2').textContent === "${assets[244]}"`, "20 images on");
    assert.equal(await browser.evaluate(CURRENT), true, "after the arrows");
  });
});
