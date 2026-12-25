import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { GENERIC_PROJECT } from "../../core/src/project/index.ts";
import { createAsset } from "../../core/src/references/create.ts";
import { DIRECTION_FILE, decideDirection, proposeDirection } from "../../core/src/references/direction.ts";
import { addReference, readLibrary, removeReference } from "../../core/src/references/library.ts";
import { linkAssets } from "../../core/src/references/links.ts";
import { addToQueue, MARKER, readQueue } from "../../core/src/runner/queue.ts";
import { flatPng } from "../../core/test/references/pictures.ts";
import { batch, makeWorld, stage, tempDir } from "../../core/test/runner/support.ts";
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
  const world = makeWorld();
  const { store } = world;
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
    const project = join(root, "project.json");
    const assets = { horse: { body: "creature" }, cart: { body: "object" } };
    writeFileSync(project, JSON.stringify({ ...GENERIC_PROJECT, assets }));
    writeFileSync(
      config,
      JSON.stringify({
        projects: [{ id: "orchard", name: "Orchard", store, project_config: project }],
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

  test("an asset linked afterwards names its idea, and does not say it was drawn from it", async () => {
    const idea = await picture("Harbour light", "#c8a028");
    addToQueue(store, batch(world, "listed", ["lantern"], [stage("concept")]));
    await linkAssets(store, [{ asset: "lantern", entries: [idea.id] }], "Fleet Task painter");
    await openPage("/gallery?asset=lantern", "document.querySelector('.came-from')");
    const text = await browser.evaluate<string>("document.querySelector('.came-from').textContent");
    assert.match(text, /Harbour light\s*linked/);
    assert.doesNotMatch(text, /Drawn with|copied into/);
  });

  test("one ticked picture can be the subject: it is saved with the asset and named in Came from", async () => {
    const form = await picture("Clay golem", "#7a48b8", { pinned: true });
    const paint = await picture("Worn brass", "#b08d3c", { pinned: true });
    const { version } = await proposeDirection(store, RULES, by);
    await decideDirection(store, version, "confirmed", by);
    const SUBJECTS = `[...${DIALOG}.querySelectorAll('[name="subject"] option')].map((one) => one.textContent)`;
    const choose = (id: string) =>
      browser.evaluate(`${DIALOG}.querySelector('[name="subject"]').value = ${JSON.stringify(id)}`);
    const tick = (id: string) => browser.evaluate(`${DIALOG}.querySelector('[value="${id}"][name="entries"]').click()`);
    await openNew();
    assert.deepEqual(await browser.evaluate(SUBJECTS), ["None: every picture is style", "Clay golem", "Worn brass"]);
    assert.equal(await browser.evaluate(`${DIALOG}.querySelector('[name="subject"]').value`), "", "style by default");
    await choose(form.id);
    await tick(form.id);
    assert.deepEqual(await browser.evaluate(SUBJECTS), ["None: every picture is style", "Worn brass"]);
    assert.equal(await browser.evaluate(`${DIALOG}.querySelector('[name="subject"]').value`), "");
    await tick(form.id);
    await choose(form.id);
    await create("golem", "A clay golem");
    await browser.until("location.search.includes('asset=golem')", "the new asset to open");
    assert.deepEqual(
      queued().map(({ brief }) => [brief?.subject, brief?.entries]),
      [[form.id, [form.id, paint.id]]],
    );
    await browser.until(
      `/Clay golem\\s*subject/.test(document.querySelector('.came-from')?.textContent)`,
      "the subject in Came from",
    );
    const text = await browser.evaluate<string>("document.querySelector('.came-from').textContent");
    assert.doesNotMatch(text, /Worn brass\s*subject/);
  });

  test("a character or creature with a subject says how it stands: a rest pose, or its subject's own", async () => {
    const form = await picture("Clay stag", "#7a48b8");
    const POSE = `${DIALOG}.querySelector('[name="pose"]')`;
    const set = (field: string, value: string) =>
      browser.evaluate(
        `(() => { const field = ${DIALOG}.querySelector('[name="${field}"]'); field.value = ${JSON.stringify(value)}; field.dispatchEvent(new Event("change", { bubbles: true })); })()`,
      );
    const pose = () => browser.evaluate(`${POSE}.checkVisibility() ? ${POSE}.value : "hidden"`);
    await openNew();
    await set("kind", "character");
    assert.equal(await pose(), "hidden", "without a subject the project's own pose rule holds");
    await browser.evaluate(`${DIALOG}.querySelector('[value="${form.id}"][name="entries"]').click()`);
    await set("subject", form.id);
    assert.equal(await pose(), "two-legs");
    await set("id", "horse");
    assert.equal(await pose(), "as-drawn", "the project says this one is no humanoid");
    await set("id", "cart");
    assert.equal(await pose(), "hidden");
    await set("id", "");
    await set("kind", "prop");
    assert.equal(await pose(), "hidden");
    await set("kind", "creature");
    assert.equal(await pose(), "as-drawn");
    await set("pose", "four-legs");
    await create("stag", "A clay stag");
    await browser.until("location.search.includes('asset=stag')", "the new asset to open");
    assert.equal(queued().find(({ brief }) => brief?.subject === form.id)?.brief?.pose, "four-legs");
    await browser.until(
      `/Rest pose on four legs/.test(document.querySelector('.came-from')?.textContent)`,
      "the pose in Came from",
    );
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
        /^This project's store cannot take new assets yet\. See Projects and storage$/,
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

  const delayed = (part: string, ms: number) =>
    browser.evaluate(
      `(() => { const real = window.fetch; window.fetch = async (url, init) => { const answer = await real(url, init); if (String(url).includes(${JSON.stringify(part)})) await new Promise((done) => setTimeout(done, ${ms})); return answer; }; })()`,
    );
  const later = (ms: number) => new Promise((done) => setTimeout(done, ms));

  test("the board shows an idea the dialog was first to read", async () => {
    const one = await picture("One", "#19827d");
    await openPage(`/ideas?idea=${one.id}`, "document.querySelector('.idea-panel')");
    await picture("Two", "#c82828");
    await browser.evaluate(`document.querySelector('.idea-panel [data-action="new-asset"]').click()`);
    await browser.until(DIALOG, "the dialog");
    await browser.key("Escape");
    await browser.until("document.querySelectorAll('.idea-card').length === 2", "both ideas on the board");
  });

  test("a late answer about another asset leaves the open one's origin in place", async () => {
    for (const id of ["cup", "pan"])
      await createAsset(store, GENERIC_PROJECT, { id, kind: "prop", prompt: "A pot", entries: [] });
    await openPage("/gallery", "document.querySelectorAll('.gallery-grid a').length >= 2");
    await delayed("origin?id=cup", 1500);
    const open = (id: string) =>
      browser.evaluate(`document.querySelector('.gallery-grid a[href*="asset=${id}"]').click()`);
    await open("cup");
    await browser.until("location.search.includes('asset=cup')", "the cup");
    await open("pan");
    await browser.until("document.querySelector('.came-from')", "the pan's origin");
    await later(2000);
    assert.match(await browser.evaluate<string>("location.search"), /asset=pan/);
    assert.ok(await browser.evaluate("document.querySelector('.came-from')"));
    assert.doesNotMatch(
      await browser.evaluate<string>("document.querySelector('.came-from').textContent"),
      /pictures were copied/,
      "no picture was used",
    );
  });

  test("two clicks open one dialog, which has a name", async () => {
    await openPage("/gallery", `document.querySelector('[data-action="new-asset"]')`);
    await delayed("/api/references", 300);
    const click = `document.querySelector('[data-action="new-asset"]').click();`;
    await browser.evaluate(click + click);
    await browser.until(DIALOG, "the dialog");
    await later(500);
    assert.equal(await browser.evaluate("document.querySelectorAll('dialog[open]').length"), 1);
    assert.equal(
      await browser.evaluate(`document.getElementById(${DIALOG}.getAttribute("aria-labelledby"))?.textContent`),
      "New asset",
    );
  });

  test("a lost answer says the asset may exist, and a name is cleaned without breaking accents", async () => {
    const pot = await picture("Théière en étain", "#19827d", { note: "A pewter pot" });
    await openPage(`/ideas?idea=${pot.id}`, "document.querySelector('.idea-panel')");
    await browser.evaluate(
      `(() => { const real = window.fetch; window.fetch = async (url, init) => { const answer = await real(url, init); if (String(url).includes("assets/create")) throw new TypeError("lost"); return answer; }; })()`,
    );
    await browser.evaluate(`document.querySelector('.idea-panel [data-action="new-asset"]').click()`);
    await browser.until(DIALOG, "the dialog");
    assert.equal(await browser.evaluate(`${DIALOG}.querySelector('[name="id"]').value`), "theiere-en-etain");
    await browser.clickAt('dialog.new-asset button[value="ok"]');
    await browser.until(
      `/may exist already/.test(${DIALOG}?.querySelector('[role="alert"]')?.textContent)`,
      "the reason",
    );
    assert.equal(queued().length, 1);
  });

  test("a slow creation says it is under way and does not pull back a person who moved on", async () => {
    await openNew();
    await delayed("assets/create", 1500);
    await create("kettle", "A round kettle");
    await browser.until("/Creating kettle/.test(document.body.textContent)", "a sign that it is under way");
    await browser.evaluate(`document.querySelector('a[data-nav][href$="/ideas"]').click()`);
    await browser.until("/kettle created/.test(document.body.textContent)", "the outcome");
    await later(300);
    assert.match(await browser.evaluate<string>("location.pathname"), /\/ideas$/);
  });

  test("a long title gives a name the server takes, and focus returns after the board changed behind the dialog", async () => {
    const long = await picture(`${"weathered harbour ".repeat(6)}`.trim(), "#19827d", { note: "A post" });
    await openPage(`/ideas?idea=${long.id}`, "document.querySelector('.idea-panel')");
    const button = `document.querySelector('.idea-panel [data-action="new-asset"]')`;
    await browser.evaluate(`${button}.focus(); ${button}.click()`);
    await browser.until(DIALOG, "the dialog");
    const name = await browser.evaluate<string>(`${DIALOG}.querySelector('[name="id"]').value`);
    assert.ok(name.length <= 80, `${name.length} characters`);
    assert.match(name, /[a-z]$/);
    await picture("Two", "#c82828");
    await browser.until("document.querySelectorAll('.idea-card').length === 2", "the board to change");
    await browser.key("Escape");
    await browser.until(`!${DIALOG}`, "the dialog to close");
    await browser.until(`document.activeElement === ${button}`, "focus back on the button");
  });

  test("New asset says what it waits for while a creation is slow", async () => {
    await openNew();
    await delayed("assets/create", 2500);
    await create("kettle", "A round kettle");
    const waits =
      "[...document.querySelectorAll('.toast')].filter((toast) => /Creating kettle/.test(toast.textContent)).length";
    await browser.until(`${waits} === 1`, "the first sign");
    await browser.evaluate(`document.querySelector('[data-action="new-asset"]').click()`);
    await browser.until(`${waits} === 2`, "the sign again");
    assert.equal(await browser.evaluate(`Boolean(${DIALOG})`), false);
    await browser.until("location.search.includes('asset=kettle')", "the kettle");
  });

  test("an unreadable queue is named as the reason", async () => {
    await openPage("/gallery", `document.querySelector('[data-action="new-asset"]')`);
    const broken = join(store, "_pipeline", "queue", "broken.json");
    mkdirSync(join(store, "_pipeline", "queue"), { recursive: true });
    writeFileSync(broken, "{}");
    await browser.evaluate(`document.querySelector('[data-action="new-asset"]').click()`);
    await browser.until("/broken\\.json/.test(document.body.textContent)", "the file that cannot be read");
  });

  test("on a phone Cancel and Create stay in sight while the ideas scroll, and the labels line up", async () => {
    for (const hex of ["#19827d", "#c82828", "#325ac8", "#ebcd3c", "#9acd32", "#a0a0a0"]) await picture(hex, hex);
    await browser.viewport(sized("phone-390"));
    await openNew();
    const shown = await browser.evaluate<{ scrolls: boolean; bottom: number; edge: number; left: number[] }>(
      `(() => { const box = ${DIALOG}; const at = (e) => e.getBoundingClientRect(); return { scrolls: box.scrollHeight > box.clientHeight, bottom: at(${CREATE}).bottom, edge: at(box).bottom, left: [box.querySelector('[name="prompt"]').closest("label"), box.querySelector("legend")].map((e) => { const text = document.createRange(); text.selectNodeContents(e); return Math.round(text.getClientRects()[0].left); }) }; })()`,
    );
    assert.ok(shown.scrolls, "the ideas do not fit");
    assert.ok(shown.bottom < shown.edge, `Create ends at ${shown.bottom}, the dialog at ${shown.edge}`);
    assert.equal(shown.left[0], shown.left[1], "one left edge");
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
