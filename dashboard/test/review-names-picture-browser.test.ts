import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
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
    ] as const)
      assert.equal(addBatch(world, batch(world, `make-${asset}`, [asset], [...stages])).code, 0);
    assert.equal(cli(world, "run").code, 0);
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
      .filter(({ stage: step }) => step === "game")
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
        const { left, right, top, bottom } = label.getBoundingClientRect();
        return [left + 12, (left + right) / 2].some((x) => document.elementFromPoint(x, (top + bottom) / 2) !== label);
      }).map((label) => label.textContent)`,
    );
    assert.deepEqual(covered, []);
    assert.match(
      await text("document.querySelector('.rv-bar .decides-too')"),
      /^This also approves 1 picture and settles 1 open choice\.$/,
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
