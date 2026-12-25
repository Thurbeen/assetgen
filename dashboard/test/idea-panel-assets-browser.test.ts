import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { linkAssets } from "../../core/src/references/links.ts";
import { readProposals } from "../../core/src/references/proposals-file.ts";
import { scratchFolder, writePng } from "../../core/test/mesh/shapes.ts";
import { batch, stage } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { answer, emptyProject, fileOf, type Side } from "./command-support.ts";
import { startDashboard } from "./dashboard-server.ts";
import { drawnByHand } from "./ideas-store.ts";

const chromium = findChromium();
const sized = (name: string) => VIEWPORTS.find((v) => v.name === name) as Viewport;
const DESKTOP = sized("desktop");
const PHONE = sized("phone-390");
const CHAT = ["--session", "evening chat"];
const HOST = "thurcast.test";
const SECRET = "synthetic-panel-secret";

const LIST = ".idea-panel .idea-comes";
const NAMES = `[...document.querySelectorAll('${LIST} .asset-name')].map((name) => name.textContent)`;
const row = (name: string) => `${LIST} li[data-asset="${name}"]`;
const text = (selector: string) => `document.querySelector('${selector}').textContent`;
const act = (action: string, value: string) => `.idea-panel [data-action="${action}"][data-value="${value}"]`;
const STATES_ARRIVED = ".idea-board .asset-tile .state-chip";
const UNDO = "#toasts .toast:last-child button";

describe("the panel of an idea shows its assets", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let server: ChildProcess;
  let at: Side;
  let board: string;
  let glass: { id: string; short: string };
  let rope: { id: string; short: string };
  let plank: { id: string; short: string };
  let fog: { id: string; short: string };

  const addIdea = (title: string) =>
    answer<{ id: string; short: string }>(at, "idea", "add", "--title", title, "--note", title);
  const openPanel = (idea: { short: string }) =>
    browser.open(
      `${board}?idea=${idea.short}`,
      `document.querySelector('.idea-panel [data-action="idea-copy"]') && document.querySelector('${STATES_ARRIVED}')`,
    );
  const linkedTo = (asset: string) =>
    readProposals(at.world.store).find((link) => link.state === "created" && link.asset === asset)?.entries ?? [];
  const link = (asset: string, ...ideas: { id: string }[]) =>
    answer(at, "asset", "link", asset, ...ideas.map(({ id }) => id), ...CHAT);
  const copied = async (selector: string) => {
    await browser.evaluate(
      `window.copied = undefined; document.addEventListener("copy", () => { window.copied = String(document.activeElement.value ?? getSelection()); }, { once: true })`,
    );
    await browser.clickAt(selector);
    await browser.until("window.copied !== undefined", "the copy");
    return browser.evaluate<string>("window.copied");
  };

  before(async () => {
    at = emptyProject();
    glass = addIdea("Harbour lantern");
    rope = addIdea("Rope");
    plank = addIdea("Plank");
    fog = addIdea("Fog");
    const picture = writePng(scratchFolder(), "drawing", 48, 48, (x, y) => [x * 4, y * 4, 140, 255]);
    const drawn = [{ id: "lantern", kind: "prop", params: { concept: { copies: { "concept.png": picture } } } }];
    answer(
      at,
      "batch",
      "add",
      fileOf("d.json", batch(at.world, "drawn", drawn, [stage("concept", { gate: "owner" })])),
    );
    answer(at, "batch", "run", "drawn");
    const recorded = [
      { id: "bollard", kind: "prop", params: {}, brief: { prompt: "A bollard", seed: 1, entries: [glass.id] } },
      ...["a", "b", "c", "d", "e", "f"].map((n) => ({ id: `crate-${n}`, kind: "prop", params: {} })),
    ];
    answer(at, "batch", "add", fileOf("r.json", batch(at.world, "recorded", recorded, [stage("concept")])));
    drawnByHand(at, "rope-coil");
    link("lantern", glass, rope);
    link("rope-coil", glass);
    for (const n of ["a", "b", "c", "d", "e", "f"]) link(`crate-${n}`, plank);
    const wanted = [{ name: "buoy", kind: "prop", prompt: "A buoy", entries: [glass.id], ends_as: "3d" }];
    answer(at, "asset", "propose", fileOf("rows.json", wanted), ...CHAT);
    const secret = join(scratchFolder(), "secret");
    writeFileSync(secret, `${SECRET}\n`);
    const config = JSON.parse(readFileSync(at.config, "utf8"));
    writeFileSync(
      at.config,
      JSON.stringify({ ...config, fleet: { command: ["true"], access: { secret_file: secret }, orchestration: true } }),
    );
    const dashboard = await startDashboard(["--config", at.config, "--allowed-host", HOST]);
    server = dashboard.server;
    board = `http://${HOST}:${dashboard.port}/p/demo/ideas`;
    browser = await Browser.launch(chromium as string, { plainHttpHost: HOST });
    await browser.viewport(DESKTOP);
    await browser.open(board, "document.querySelector('.idea-card')");
    await browser.evaluate(`localStorage.setItem("thurcast-fleet-secret", ${JSON.stringify(SECRET)})`);
  });

  after(async () => {
    await browser?.close();
    server?.kill();
  });

  test("each asset with its state and who linked it, then the wanted one with the form it ends as", async () => {
    await openPanel(glass);
    assert.deepEqual(await browser.evaluate(NAMES), ["lantern", "bollard", "rope-coil", "buoy"]);
    assert.equal(await browser.evaluate(text(`${row("lantern")} .state-chip`)), "waiting for you");
    assert.match(await browser.evaluate<string>(text(row("lantern"))), /by .*evening chat/);
    assert.match(
      await browser.evaluate<string>(`document.querySelector('${row("lantern")} a').getAttribute("href")`),
      /\/p\/demo\/assets\?type=2d&asset=lantern$/,
    );
    assert.match(await browser.evaluate<string>(`document.querySelector('${row("lantern")} img').src`), /\/thumb\//);
    assert.match(await browser.evaluate<string>(text(row("buoy"))), /wanted/);
    assert.match(await browser.evaluate<string>(text(row("buoy"))), /3D/);
    assert.equal(await browser.evaluate(`document.querySelector('${row("buoy")} .state-chip')`), null);
    await openPanel(fog);
    assert.match(await browser.evaluate<string>(text(LIST)), /no asset yet/);
  });

  test("only a link can be taken away, and Undo gives the asset back the ideas it had", async () => {
    await openPanel(glass);
    assert.match(await browser.evaluate<string>(text(row("bollard"))), /drawn from this idea/);
    for (const name of ["bollard", "buoy"])
      assert.equal(await browser.evaluate(`document.querySelector('${act("idea-unlink", name)}')`), null);
    await browser.clickAt(act("idea-unlink", "lantern"));
    await browser.until(`!${NAMES}.includes("lantern")`, "the tile to go");
    await browser.until(`document.querySelector('${UNDO}')`, "the notice with Undo");
    assert.deepEqual(linkedTo("lantern"), [rope.id]);
    await browser.clickAt(UNDO);
    await browser.until(`${NAMES}.includes("lantern")`, "the tile to come back");
    assert.deepEqual(linkedTo("lantern").toSorted(), [glass.id, rope.id].toSorted());
  });

  test("Undo keeps what an agent changed since", async () => {
    await openPanel(glass);
    await browser.clickAt(act("idea-unlink", "lantern"));
    await browser.until(`document.querySelector('${UNDO}')`, "the notice with Undo");
    try {
      await linkAssets(at.world.store, [{ asset: "lantern", entries: [plank.id] }], "evening chat");
      await browser.clickAt(UNDO);
      await browser.until(`${NAMES}.includes("lantern")`, "the tile to come back");
      assert.deepEqual(linkedTo("lantern").toSorted(), [glass.id, plank.id].toSorted());
    } finally {
      link("lantern", glass, rope);
    }
  });

  test("a refused unlink puts the asset back and says why", async () => {
    await openPanel(glass);
    await browser.evaluate(
      `(() => { const real = fetch; window.fetch = (url, ...more) => String(url).endsWith("/api/asset/unlink") ? Promise.resolve(new Response('{"error":"the store is read-only"}', { status: 409 })) : real(url, ...more); })()`,
    );
    await browser.clickAt(act("idea-unlink", "rope-coil"));
    await browser.until(
      "document.querySelector('#toasts .toast.error')?.textContent.includes('the store is read-only')",
      "the reason",
    );
    assert.ok((await browser.evaluate<string[]>(NAMES)).includes("rope-coil"));
    assert.equal(await browser.evaluate("document.activeElement.closest('.idea-comes') !== null"), true);
    assert.deepEqual(linkedTo("rope-coil"), [glass.id]);
  });

  test("a copy on a plain-HTTP host holds the short name of the idea and the name of the asset", async () => {
    await openPanel(glass);
    assert.equal(await browser.evaluate("window.isSecureContext"), false);
    assert.equal(
      await copied('.idea-panel [data-action="idea-copy"]:not([data-value])'),
      `Idea ${glass.short} "Harbour lantern" in project Demo: `,
    );
    assert.match(await browser.evaluate<string>(text("#toasts .toast:last-child")), /Copied/);
    assert.equal(await copied(act("idea-copy", "lantern")), `Asset lantern (from idea ${glass.short}): `);
  });

  test("a link an agent adds appears, and keeps the opened list and the focus", async () => {
    await openPanel(plank);
    assert.equal((await browser.evaluate<string[]>(NAMES)).length, 4);
    const more = '.idea-panel [data-action="idea-assets-more"]';
    assert.equal(await browser.evaluate(text(more)), "+2 more");
    await browser.clickAt(more);
    await browser.until(`${NAMES}.length === 6`, "every asset");
    await browser.evaluate(`document.querySelector('${act("idea-copy", "crate-e")}').focus()`);
    link("rope-coil", glass, plank);
    await browser.until(`${NAMES}.includes("rope-coil")`, "the new link");
    assert.equal(await browser.evaluate(`${NAMES}.length`), 7);
    assert.equal(await browser.evaluate("document.activeElement.dataset.value"), "crate-e");
  });

  test("nothing in the panel is wider than a phone", async () => {
    await browser.viewport(PHONE);
    await openPanel(glass);
    const wider = `[document.documentElement, document.querySelector('.idea-panel')].filter((e) => e.scrollWidth > e.clientWidth).length`;
    assert.equal(await browser.evaluate(wider), 0);
    await browser.viewport(DESKTOP);
  });
});
