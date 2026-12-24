import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { DIRECTION_FILE, decideDirection, proposeDirection } from "../../core/src/references/direction.ts";
import { addReference, readLibrary, removeReference } from "../../core/src/references/library.ts";
import { MARKER, readQueue } from "../../core/src/runner/queue.ts";
import { flatPng } from "../../core/test/references/pictures.ts";
import { makeWorld, tempDir } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const sized = (name: string) => VIEWPORTS.find((v) => v.name === name) as Viewport;
const SECRET = "s3cret-for-assets";
const DIALOG = "document.querySelector('dialog[open].new-asset')";
const CREATE = `${DIALOG}.querySelector('button[value="ok"]')`;
const TICKED = `[...${DIALOG}.querySelectorAll('[name="entries"]:checked')].map((box) => box.closest("label").textContent.trim())`;
const RULES = { style: "Painted wood under a low sun.", palette: [], do: [], dont: [] };

describe("a new asset from chosen ideas", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let server: ChildProcess;
  let base: string;
  const { store } = makeWorld();
  const by = "owner";
  const queued = () => readQueue(store).flatMap(({ batch }) => batch.assets.map(({ id, brief }) => ({ id, brief })));
  const picture = async (title: string, hex: string, more: object = {}) =>
    addReference(store, { bytes: await flatPng(hex), title, state: "ready", by, ...more });
  const openPage = (path: string, ready: string) => browser.open(`${base}/p/orchard${path}`, ready);
  const openNew = async () => {
    await openPage("/gallery", `document.querySelector('[data-action="new-asset"]')`);
    await browser.evaluate(`document.querySelector('[data-action="new-asset"]').click()`);
    await browser.until(DIALOG, "the dialog");
  };
  const type = async (field: string, text: string) => {
    await browser.clickAt(`dialog.new-asset [name="${field}"]`);
    await browser.evaluate(`document.querySelector('dialog.new-asset [name="${field}"]').select()`);
    await browser.type(text);
  };
  const create = async (name: string, prompt: string) => {
    await type("id", name);
    await type("prompt", prompt);
    await browser.clickAt('dialog.new-asset button[value="ok"]');
  };

  before(async () => {
    const root = tempDir("new-asset");
    writeFileSync(join(root, "secret"), `${SECRET}\n`);
    const config = join(root, "dashboard.json");
    writeFileSync(
      config,
      JSON.stringify({
        projects: [{ id: "orchard", name: "Orchard", store }],
        fleet: { command: ["true"], access: { secret_file: join(root, "secret") }, orchestration: true },
      }),
    );
    ({ server, base } = await startDashboard(["--config", config]));
    browser = await Browser.launch(chromium as string);
    await browser.open(`${base}/p/orchard/ideas`, "document.querySelector('main h1')");
    await browser.evaluate(`localStorage.setItem("thurcast-fleet-secret", ${JSON.stringify(SECRET)})`);
  });

  after(async () => {
    await browser?.close();
    server?.kill();
  });

  beforeEach(async () => {
    for (const { id } of readLibrary(store)) await removeReference(store, id);
    rmSync(join(store, DIRECTION_FILE), { force: true });
    rmSync(join(store, "_pipeline", "queue"), { recursive: true, force: true });
    await browser.viewport(sized("desktop"));
  });

  test("New asset lists the ready ideas, ticks the ones that lead, and queues one batch drawn from them", async () => {
    const lead = await picture("Lagoon", "#19827d", { pinned: true });
    await picture("Ember", "#c82828");
    await picture("Unsorted", "#325ac8", { state: "draft" });
    const { version } = await proposeDirection(store, RULES, by);
    await decideDirection(store, version, "confirmed", by);
    await openNew();
    const text = await browser.evaluate<string>(`${DIALOG}.textContent`);
    assert.match(text, /Ember/);
    assert.doesNotMatch(text, /Unsorted/, "a draft is never offered");
    assert.match(text, /1 of 3 pictures/);
    assert.match(text, /v1, confirmed/);
    assert.deepEqual(await browser.evaluate(TICKED), ["Lagoon"]);

    await create("Rope coil", "A coil of thick rope");
    await browser.until("location.search.includes('asset=Rope-coil')", "the new asset to open");
    assert.deepEqual(
      queued().map(({ id, brief }) => [id, brief?.prompt, brief?.direction, brief?.entries]),
      [["Rope-coil", "A coil of thick rope", 1, [lead.id]]],
    );
    assert.equal(readQueue(store).length, 1);
    await browser.until(
      `/Lagoon/.test(document.querySelector('.came-from')?.textContent) && /direction v1/.test(document.querySelector('.came-from').textContent)`,
      "where the asset came from",
    );
    await removeReference(store, lead.id);
    await openPage("/gallery?asset=Rope-coil", "document.querySelector('.came-from')");
    assert.match(await browser.evaluate<string>("document.querySelector('.came-from').textContent"), /removed/);
  });

  test("a fourth picture is refused with a sentence, and a written idea does not count as one", async () => {
    for (const [title, hex] of [
      ["One", "#19827d"],
      ["Two", "#c82828"],
      ["Three", "#325ac8"],
      ["Four", "#ebcd3c"],
    ] as const)
      await picture(title, hex);
    await addReference(store, { title: "Repairs", note: "Always one repair", state: "ready", by });
    await openNew();
    const tick = (at: number) => browser.evaluate(`${DIALOG}.querySelectorAll('[name="entries"]')[${at}].click()`);
    for (const at of [0, 1, 2, 3, 4]) await tick(at);
    assert.match(await browser.evaluate<string>(`${DIALOG}.textContent`), /4 of 3 pictures/);
    assert.match(await browser.evaluate<string>(`${DIALOG}.querySelector('[role="alert"]').textContent`), /untick 1/);
    assert.equal(await browser.evaluate(`${CREATE}.disabled`), true);
    await browser.evaluate(`${DIALOG}.querySelector('[name="entries"]:checked[data-picture]').click()`);
    assert.equal(await browser.evaluate(`${CREATE}.disabled`), false);
  });

  test("with no idea and no direction the asset is still created, and the dialog says what is used", async () => {
    await openNew();
    const text = await browser.evaluate<string>(`${DIALOG}.textContent`);
    assert.match(text, /No idea is ready/);
    assert.match(text, /none confirmed: the project's own style text is used/);
    await create("kettle", "A round kettle");
    await browser.until("location.search.includes('asset=kettle')", "the new asset to open");
    assert.deepEqual(queued()[0]?.brief?.entries ?? [], []);
  });

  test("a refusal keeps the dialog and everything typed in it", async () => {
    await openNew();
    await create("kettle", "A round kettle");
    await browser.until("location.search.includes('asset=kettle')", "the first kettle");
    await openNew();
    await create("kettle", "Another kettle");
    await browser.until(`/already exists/.test(${DIALOG}?.querySelector('[role="alert"]')?.textContent)`, "the reason");
    assert.equal(await browser.evaluate(`${DIALOG}.querySelector('[name="prompt"]').value`), "Another kettle");
    await create("kettle-2", "Another kettle");
    await browser.until("location.search.includes('asset=kettle-2')", "the second kettle");
    assert.equal(queued().length, 2);
  });

  test("a store the pipeline does not write to keeps Create off and says why", async () => {
    const marker = join(store, MARKER);
    renameSync(marker, `${marker}.away`);
    try {
      await openNew();
      assert.equal(await browser.evaluate(`${CREATE}.disabled`), true);
      assert.ok(await browser.evaluate(`${CREATE}.classList.contains("approve")`));
      assert.match(
        await browser.evaluate<string>(`${DIALOG}.querySelector('[role="alert"]').textContent`),
        /not a runner store/,
      );
    } finally {
      renameSync(`${marker}.away`, marker);
    }
    assert.ok(existsSync(marker));
  });

  test("an idea's panel and a selection on the board open the same dialog with those ideas", async () => {
    const lamp = await picture("Street lamp", "#ebcd3c", { note: "Tall and thin" });
    await picture("Ember", "#c82828");
    const draft = await picture("Unsorted", "#325ac8", { state: "draft" });
    await openPage(`/ideas?idea=${draft.id}`, "document.querySelector('.idea-panel')");
    assert.equal(
      await browser.evaluate(`document.querySelector('.idea-panel [data-action="new-asset"]').disabled`),
      true,
    );
    await openPage(`/ideas?idea=${lamp.id}`, "document.querySelector('.idea-panel')");
    await browser.clickAt('.idea-panel [data-action="new-asset"]');
    await browser.until(DIALOG, "the dialog");
    assert.deepEqual(await browser.evaluate(TICKED), ["Street lamp"]);
    assert.equal(await browser.evaluate(`${DIALOG}.querySelector('[name="id"]').value`), "street-lamp");
    assert.equal(await browser.evaluate(`${DIALOG}.querySelector('[name="prompt"]').value`), "Tall and thin");
    await browser.key("Escape");
    await browser.until(`!${DIALOG}`, "the dialog to close");
    assert.ok(await browser.evaluate("document.querySelector('.idea-panel')"), "Escape closes the dialog alone");

    await openPage("/ideas", "document.querySelectorAll('.idea-card').length === 3");
    await browser.evaluate(`document.querySelector('[data-action="ideas-choose"]').click()`);
    await browser.evaluate(
      `[...document.querySelectorAll(".idea-card button")].forEach((_, n) => document.querySelectorAll(".idea-card button")[n].click())`,
    );
    await browser.clickAt('.idea-bar [data-action="new-asset"]');
    await browser.until(DIALOG, "the dialog for the selection");
    assert.deepEqual((await browser.evaluate<string[]>(TICKED)).sort(), ["Ember", "Street lamp"]);
    assert.match(await browser.evaluate<string>(`${DIALOG}.textContent`), /1 draft is left out/);
  });

  test("Start a run stays the only coral control on Assets, and the dialog fits a phone", async () => {
    await picture("Lagoon", "#19827d", { pinned: true });
    await openNew();
    await create("kettle", "A round kettle");
    await browser.until("location.search.includes('asset=kettle')", "the asset");
    for (const name of ["desktop", "phone-390", "phone-360"]) {
      await browser.viewport(sized(name));
      await openPage("/gallery", "document.querySelector('.gallery-grid')");
      assert.deepEqual(
        await browser.evaluate(`[...document.querySelectorAll("main .btn.approve")].map((b) => b.textContent.trim())`),
        ["Start a run"],
      );
      const apart = await browser.evaluate<number>(
        `document.querySelector("main .start-run").getBoundingClientRect().left - document.querySelector('main [data-action="new-asset"]').getBoundingClientRect().right`,
      );
      assert.ok(apart >= 0 && apart < 24, `${name}: New asset sits beside Start a run, not ${apart} px away`);
      await browser.evaluate(`document.querySelector('[data-action="new-asset"]').click()`);
      await browser.until(DIALOG, "the dialog");
      assert.ok(await browser.evaluate(`${DIALOG}.scrollWidth <= ${DIALOG}.clientWidth`), `${name}: the dialog`);
      assert.ok(await browser.evaluate("document.documentElement.scrollWidth <= innerWidth"), name);
      await browser.key("Escape");
    }
  });
});
