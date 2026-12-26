import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { addBatch, batch, cli, makeWorld, stage, tempDir, type World } from "../../core/test/runner/support.ts";
import { Browser, findChromium, markedPng, VIEWPORTS, type Viewport } from "./browser.ts";
import { lines, type Side } from "./command-support.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const LAPTOP = VIEWPORTS.find((v) => v.name === "laptop") as Viewport;
const PHONE = VIEWPORTS.find((v) => v.width === 390) as Viewport;
const APPROVES = "This also approves the picture.";
const LINE = "document.querySelector('.inbox-detail .decides-too')";

type Item = { asset: string; stage: string; decidesToo?: { round: string; stage: string; approves: boolean }[] };

describe("Review names every picture that the approval of a model decides", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let world: World;
  let config: string;
  let dashboard: { server: ChildProcess; base: string };
  const page = (path: string) => `${dashboard.base}/p/demo${path}`;
  const open = (asset: string) =>
    browser.open(page(`/review?asset=${asset}`), "document.querySelector('[data-action=step-approve]')");
  const text = (element: string) =>
    browser.evaluate<string>(`${element}?.textContent.replace(/\\s+/g, " ").trim() ?? ""`);

  before(async () => {
    world = makeWorld();
    const png = join(tempDir("review-names-picture"), "picture.png");
    writeFileSync(png, markedPng(64, 64));
    const drawn = (name: string, files: string[]) =>
      stage(name, {
        gate: "owner",
        params: { files: [], copies: Object.fromEntries(files.map((file) => [file, png])) },
      });
    const model = stage("game", { gate: "owner", params: { files: ["game.glb"], copies: { "still.png": png } } });
    for (const [asset, stages] of [
      ["lantern", [drawn("concept", ["picture.png"]), model]],
      ["kettle", [drawn("preview", ["design-1.png", "design-2.png"]), model]],
      ["anvil", [model]],
      ["crate", [drawn("concept", ["picture.png"]), model]],
      ["barrel", [drawn("concept", ["picture.png"]), { ...model, gate: "qa" }]],
      ["bucket", [drawn("concept", ["picture.png"]), model]],
      ["stool", [drawn("concept", ["picture.png"]), model]],
      [
        "table",
        [drawn("concept", ["picture.png"]), stage("shape", { gate: "owner", params: { files: ["shape.glb"] } }), model],
      ],
      [
        "bench",
        [drawn("concept", ["picture.png"]), stage("shape", { gate: "owner", params: { files: ["shape.glb"] } }), model],
      ],
    ] as const)
      assert.equal(addBatch(world, batch(world, `make-${asset}`, [asset], [...stages])).code, 0);
    assert.equal(cli(world, "run").code, 0);
    const again = stage("game", { gate: "owner", params: { files: ["game-2.glb"], copies: { "still.png": png } } });
    assert.equal(addBatch(world, batch(world, "again-crate", ["crate"], [again])).code, 0);
    assert.equal(addBatch(world, batch(world, "again-bench", ["bench"], [again])).code, 0);
    assert.equal(addBatch(world, batch(world, "owner-barrel", ["barrel"], [model])).code, 0);
    assert.equal(cli(world, "run").code, 0);
    writeFileSync(join(world.store, "bucket", "concept", "r1", "picture.png"), markedPng(32, 32));
    rmSync(join(world.store, "stool", "concept", "r1", "picture.png"));
    config = join(tempDir("dashboard-review-names"), "dashboard.json");
    writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", name: "Demo", store: world.store }] }));
    dashboard = await startDashboard(["--config", config]);
    browser = await Browser.launch(chromium as string);
  });

  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  test("the report behind Review carries each picture that is decided too", async () => {
    const { groups } = (await (await fetch(page("/api/inbox"))).json()) as { groups: { items: Item[] }[] };
    const named = groups
      .flatMap(({ items }) => items)
      .filter(({ asset, stage: step }) => step === "game" && ["anvil", "kettle", "lantern"].includes(asset))
      .map(({ asset, decidesToo = [] }) => [
        asset,
        ...decidesToo.map(({ round, stage: step, approves }) => `${step} ${round} ${approves}`),
      ]);
    assert.deepEqual(named.toSorted(), [["anvil"], ["kettle", "preview r1 false"], ["lantern", "concept r1 true"]]);
  });

  for (const viewport of [LAPTOP, PHONE])
    test(`at ${viewport.width}px the model shows its picture and says, before the button, that Approve decides it`, async () => {
      await browser.viewport(viewport);
      await open("lantern");
      assert.equal(await text(LINE), APPROVES);
      await browser.until(`${LINE}.querySelector("img")?.naturalWidth > 0`, "the small picture");
      const seen = await browser.evaluate<string>(
        `(() => { const { left, top } = ${LINE}.querySelector("span").getBoundingClientRect(); return document.elementFromPoint(left + 4, top + 4)?.textContent ?? ""; })()`,
      );
      assert.equal(seen, APPROVES);
      const { line, approve, right } = await browser.evaluate<{ line: number; approve: number; right: number }>(
        `({ line: ${LINE}.getBoundingClientRect().bottom, right: ${LINE}.getBoundingClientRect().right,
            approve: document.querySelector('[data-action=step-approve]').getBoundingClientRect().top })`,
      );
      assert.ok(line <= approve, `the line ends at ${line}, the button starts at ${approve}`);
      assert.ok(right <= viewport.width, `the line ends at ${right} of ${viewport.width}`);
    });

  test("an open choice of designs is settled, not approved, and a model without a picture says nothing", async () => {
    await browser.viewport(LAPTOP);
    await open("kettle&batch=make-kettle&stage=game");
    assert.equal(await text(LINE), "This also settles preview of r1 without approving it.");
    await open("anvil");
    assert.equal(await text(LINE), "");
  });

  test("a model that a newer version replaced still names the picture it settles", async () => {
    await browser.viewport(LAPTOP);
    await open("crate&batch=make-crate&stage=game");
    assert.equal(await text(LINE), "This also settles concept of r1 without approving it.");
  });

  test("a 3D step before the result settles no picture and says nothing of one", async () => {
    await browser.viewport(LAPTOP);
    for (const asset of ["table", "bench"]) {
      await open(`${asset}&batch=make-${asset}&stage=shape`);
      assert.equal(
        await browser.evaluate("document.querySelector('.inbox-detail .decides-too') === null"),
        true,
        asset,
      );
    }
    await open("table&batch=make-table&stage=game");
    assert.equal(await text(LINE), "This also approves the picture.");
    await open("bench&batch=make-bench&stage=game");
    assert.equal(await text(LINE), "This also settles concept of r1 without approving it.");
  });

  test("a model with a QA gate in one batch and a person's in another names the picture", async () => {
    await browser.viewport(LAPTOP);
    await open("barrel&batch=owner-barrel&stage=game");
    assert.match(await text(LINE), /^This also (approves the picture|settles concept of r1 without approving it)\.$/);
  });

  test("a picture whose file changed or is gone says so and is not drawn as if it were the one made", async () => {
    await browser.viewport(LAPTOP);
    for (const [asset, why] of [
      ["bucket", /its file changed since it was made/],
      ["stool", /its file was not found/],
    ] as const) {
      await open(`${asset}&batch=make-${asset}&stage=game`);
      assert.match(await text(LINE), why);
      assert.equal(await browser.evaluate(`${LINE}.querySelector("img") === null`), true);
    }
  });

  test("on a phone the message with Undo covers neither the line, also with a note open, nor the grid's buttons", async () => {
    await browser.viewport(PHONE);
    const overlap = (part: string) =>
      browser.evaluate<boolean>(
        `(() => { const a = document.querySelector('[data-held]').getBoundingClientRect(), b = document.querySelector(${JSON.stringify(part)}).getBoundingClientRect(); return a.bottom > b.top && a.top < b.bottom; })()`,
      );
    await open("anvil&type=3d");
    await browser.clickAt(".inbox-detail [data-action=step-approve]");
    await browser.until(`document.querySelector('[data-held]') && ${LINE}`, "the next model with its line");
    assert.equal(await overlap(".inbox-detail .decides-too"), false);
    await browser.evaluate("document.querySelector('.rv-dock textarea').focus()");
    assert.equal(await overlap(".inbox-detail .decides-too"), false);
    await browser.clickAt("[data-held] button");
    await browser.until("!document.querySelector('[data-held]')", "Undo");
    assert.equal(existsSync(join(world.store, "_pipeline", "reviews.json")), false, "Undo with a note open was missed");
    await browser.until("document.querySelector('[data-mode=grid]')", "the switch to the grid");
    await browser.clickAt("[data-mode=grid]");
    await browser.until("document.querySelector('.rv-tile[data-asset=crate]')", "the tile");
    await browser.tap(".rv-tile[data-asset=crate]");
    await browser.until("document.querySelector('[data-action=grid-approve]:not([disabled])')", "one selected");
    await browser.clickAt("[data-action=grid-approve]");
    await browser.until("document.querySelector('[data-held]')", "the message with Undo");
    await browser.clickAt("[data-action=grid-all]");
    await browser.until("document.querySelector('.rv-bar .decides-too')", "the count");
    assert.equal(await overlap("[data-action=grid-clear]"), false);
    await browser.clickAt("[data-held] button");
    await browser.until("!document.querySelector('[data-held]')", "the second Undo");
    await browser.clickAt("[data-mode=one]");
  });

  test("status names the picture in the line that offers the approval", () => {
    const told = lines({ world, config }, "status");
    assert.match(told, /lantern .*also approves concept of r1/);
    assert.doesNotMatch(told, /anvil .*also/);
  });

  test("the grid marks the model and says before Approve how many pictures are decided too", async () => {
    await browser.viewport(LAPTOP);
    await open("lantern&type=3d");
    await browser.clickAt("[data-mode=grid]");
    await browser.until("document.querySelector('.rv-tile[data-asset=lantern]')", "the grid");
    assert.equal(await text("document.querySelector('.rv-tile[data-asset=lantern] .rv-tile-too')"), "+ its picture");
    assert.equal(await text("document.querySelector('.rv-tile[data-asset=anvil] .rv-tile-too')"), "");
    await browser.clickAt("[data-action=grid-all]");
    const covered = await browser.evaluate<string[]>(
      `[...document.querySelectorAll('.rv-tile-too')].filter((label) => {
        label.scrollIntoView({ block: "center" });
        const { left, right, top, bottom } = label.getBoundingClientRect();
        return [left + 12, (left + right) / 2].some((x) => document.elementFromPoint(x, (top + bottom) / 2) !== label);
      }).map((label) => label.textContent)`,
    );
    assert.deepEqual(covered, []);
    assert.match(
      await text("document.querySelector('.rv-bar .decides-too')"),
      /^This also approves \d pictures and settles \d other results\.$/,
    );
  });

  test("the message with Undo names the picture, and Undo takes both back", async () => {
    await browser.viewport(LAPTOP);
    await open("lantern");
    await browser.clickAt(".inbox-detail [data-action=step-approve]");
    assert.match(await text("document.querySelector('.toasts')"), /Approved lantern and its picture/);
    await browser.clickAt("[data-held] button");
    await browser.until(`${LINE}?.textContent.includes("approves")`, "the line after Undo");
  });

  test("gate list names the picture under the model", () => {
    const at: Side = { world, config };
    assert.match(lines(at, "gate", "list"), /lantern {2}approving game also approves concept of r1/);
    assert.match(lines(at, "gate", "list"), /kettle {2}approving game also settles preview of r1/);
  });
});
