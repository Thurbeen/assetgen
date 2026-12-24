import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { GENERIC_PROJECT } from "../../core/src/project/index.ts";
import { DIRECTION_FILE, proposeDirection } from "../../core/src/references/direction.ts";
import { addReference, readLibrary, removeReference } from "../../core/src/references/library.ts";
import { editProposal, PROPOSALS_FILE, proposeFromIdeas, readProposals } from "../../core/src/references/proposals.ts";
import { MARKER, readQueue } from "../../core/src/runner/queue.ts";
import { flatPng } from "../../core/test/references/pictures.ts";
import { makeWorld, tempDir } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const sized = (name: string) => VIEWPORTS.find((v) => v.name === name) as Viewport;
const SECRET = "s3cret-for-the-list";
const MAIN = "document.querySelector('main').textContent";
const ROWS = "document.querySelectorAll('.list-row').length";
const CREATE = `document.querySelector('[data-action="list-create"]')`;

describe("the Asset list tab", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let server: ChildProcess;
  let base: string;
  const { store } = makeWorld();
  const by = "owner";
  const picture = async (title: string, hex: string, more: object = {}) =>
    addReference(store, { bytes: await flatPng(hex), title, state: "ready", by, ...more });
  const written = (title: string, note: string) => addReference(store, { title, note, state: "ready", by });
  const openList = (ready = `document.querySelector('.idea-tabs')`) =>
    browser.open(`${base}/p/orchard/ideas?tab=assets`, ready);
  const press = (action: string) => browser.clickAt(`[data-action="${action}"]`);
  const rowOf = (name: string) => {
    const row = readProposals(store).find((candidate) => candidate.name === name);
    assert.ok(row, `a row named ${name}`);
    return row;
  };
  const field = (name: string, part: string) => `.list-row[data-row="${rowOf(name).id}"] [name="${part}"]`;
  const retype = async (selector: string, text: string) => {
    await browser.clickAt(selector);
    await browser.evaluate(`document.querySelector(${JSON.stringify(selector)}).select()`);
    await browser.type(text);
  };
  const dock = async () => {
    const crate = await picture("Crate", "#19827d", { group: "Dock props", note: "Chunky planks", pinned: true });
    const rope = await picture("Rope", "#c82828", { group: "Dock props" });
    const lamp = await written("Storm lamp", "A lamp with a red glass");
    return { crate, rope, lamp };
  };

  before(async () => {
    const root = tempDir("asset-list");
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
    for (const file of [DIRECTION_FILE, PROPOSALS_FILE]) rmSync(join(store, file), { force: true });
    for (const folder of [join("_pipeline", "queue"), "dock-props", "cargo"])
      rmSync(join(store, folder), { recursive: true, force: true });
    await browser.viewport(sized("desktop"));
  });

  test("with nothing ready the tab says what is missing and proposes nothing", async () => {
    await addReference(store, { title: "Unsure", note: "Maybe", by });
    await openList("document.querySelector('.empty-state')");
    assert.match(await browser.evaluate<string>(MAIN), /Mark at least one idea ready/);
    assert.equal(await browser.evaluate(`document.querySelector('[data-action="list-propose"]').disabled`), true);
  });

  test("propose, edit, untick, create: exactly the ticked rows become assets and link to them", async () => {
    const { crate, rope } = await dock();
    await openList("document.querySelector('.empty-state')");
    await press("list-propose");
    await browser.until(`${ROWS} === 2`, "two rows");
    assert.equal(readQueue(store).length, 0);
    assert.match(await browser.evaluate<string>(MAIN), /No direction is confirmed/);
    assert.equal(await browser.evaluate(`${CREATE}.textContent`), "Create 2 assets");

    await retype(field("dock-props", "name"), "cargo");
    await browser.clickAt(field("storm-lamp", "tick"));
    await browser.until(`${CREATE}.textContent === "Create 1 asset"`, "one ticked");
    await press("list-create");
    await browser.until("document.querySelector('dialog[open]')", "the question");
    assert.match(await browser.evaluate<string>("document.querySelector('dialog[open]').textContent"), /cargo/);
    assert.doesNotMatch(
      await browser.evaluate<string>("document.querySelector('dialog[open]').textContent"),
      /storm-lamp/,
    );
    await browser.clickAt('dialog[open] button[value="ok"]');
    await browser.until(`document.querySelector('.list-row a[href*="asset=cargo"]')`, "the link to the asset");
    assert.deepEqual(
      readQueue(store).flatMap(({ batch }) => batch.assets.map(({ id, brief }) => [id, brief?.entries])),
      [["cargo", [crate.id, rope.id]]],
    );
    assert.deepEqual(
      readProposals(store).map(({ name, state }) => [name, state]),
      [
        ["cargo", "created"],
        ["storm-lamp", "proposed"],
      ],
    );
    assert.equal(await browser.evaluate(`${CREATE}.disabled`), true, "nothing is ticked any more");
  });

  test("proposing again adds only new ideas and keeps an edited row", async () => {
    await dock();
    await proposeFromIdeas(store, GENERIC_PROJECT, by);
    await openList(`${ROWS} === 2`);
    await retype(field("storm-lamp", "prompt"), "A lamp with a blue glass");
    await written("Bell", "A brass bell");
    await press("list-propose");
    await browser.until(`${ROWS} === 3`, "the new row");
    assert.equal(rowOf("storm-lamp").prompt, "A lamp with a blue glass");
    await press("list-propose");
    await browser.until("/already has a row/.test(document.body.textContent)", "nothing new");
    assert.equal(readProposals(store).length, 3);
  });

  test("typing survives a change from an agent, and a refused name keeps its text with the reason", async () => {
    await dock();
    await proposeFromIdeas(store, GENERIC_PROJECT, by);
    await openList(`${ROWS} === 2`);
    const prompt = field("storm-lamp", "prompt");
    await retype(prompt, "A lamp on a hook");
    await editProposal(store, GENERIC_PROJECT, rowOf("dock-props").id, { name: "crates" });
    await browser.until(
      `[...document.querySelectorAll('.list-row [name="name"]')].some((x) => x.value === "crates")`,
      "the agent's change",
    );
    assert.equal(await browser.evaluate(`document.querySelector(${JSON.stringify(prompt)}).value`), "A lamp on a hook");
    assert.equal(
      await browser.evaluate(`document.activeElement === document.querySelector(${JSON.stringify(prompt)})`),
      true,
    );
    const name = field("storm-lamp", "name");
    await retype(name, "!!!");
    await browser.key("Tab");
    await browser.until("document.querySelector('.list-row [role=\"alert\"]')", "the reason");
    assert.equal(await browser.evaluate(`document.querySelector(${JSON.stringify(name)}).value`), "!!!");
    await press("list-create");
    await browser.until("/Correct the marked/.test(document.body.textContent)", "why nothing is created");
    assert.equal(readQueue(store).length, 0);
  });

  test("a refused row says why on the row while the others are created", async () => {
    const { lamp } = await dock();
    await proposeFromIdeas(store, GENERIC_PROJECT, by);
    await openList(`${ROWS} === 2`);
    await removeReference(store, lamp.id);
    await browser.until("/no longer ready/.test(document.querySelector('main').textContent)", "the missing idea");
    await press("list-create");
    await browser.until("document.querySelector('dialog[open]')", "the question");
    await browser.clickAt('dialog[open] button[value="ok"]');
    await browser.until(
      "/no entry/.test(document.querySelector('.list-row [role=\"alert\"]')?.textContent)",
      "the reason",
    );
    assert.deepEqual(
      readProposals(store).map(({ state }) => state),
      ["created", "proposed"],
    );
  });

  test("dismiss can be undone, and the ideas of a row can be changed", async () => {
    const { crate, rope, lamp } = await dock();
    await proposeFromIdeas(store, GENERIC_PROJECT, by);
    await openList(`${ROWS} === 2`);
    await browser.clickAt(`.list-row[data-row="${rowOf("storm-lamp").id}"] [data-action="list-dismiss"]`);
    await browser.until(`${ROWS} === 1`, "the row to leave");
    assert.equal(rowOf("storm-lamp").state, "dismissed");
    await browser.clickAt(".toast button");
    await browser.until(`${ROWS} === 2`, "the row back");
    await browser.clickAt(`.list-row[data-row="${rowOf("dock-props").id}"] [data-action="list-ideas"]`);
    await browser.until("document.querySelector('dialog[open].new-asset')", "the ideas to choose from");
    await browser.evaluate(`document.querySelector('dialog[open] [value="${crate.id}"]').click()`);
    await browser.evaluate(`document.querySelector('dialog[open] [value="${lamp.id}"]').click()`);
    await browser.clickAt('dialog[open] button[value="ok"]');
    await browser.until("!document.querySelector('dialog[open]')", "the dialog to close");
    await browser.until(
      `document.querySelector('.list-row[data-row="${rowOf("dock-props").id}"] .list-from a[href*="${lamp.id}"]')`,
      "the new idea on the row",
    );
    assert.deepEqual([...rowOf("dock-props").entries].sort(), [rope.id, lamp.id].sort());
  });

  test("a store the pipeline does not own keeps Create off with one sentence and a link", async () => {
    await dock();
    await proposeFromIdeas(store, GENERIC_PROJECT, by);
    const marker = join(store, MARKER);
    renameSync(marker, `${marker}.away`);
    try {
      await openList(`${ROWS} === 2`);
      assert.equal(await browser.evaluate(`${CREATE}.disabled`), true);
      const why = await browser.evaluate<string>("document.querySelector('.action-reason').textContent");
      assert.equal(why, "This project's store cannot take new assets yet. See Projects and storage");
      assert.ok(await browser.evaluate(`document.querySelector('.action-reason a[href$="/settings/projects"]')`));
    } finally {
      renameSync(`${marker}.away`, marker);
    }
  });

  test("one coral control, and at phone width each row is a card with nothing scrolling sideways", async () => {
    await dock();
    await proposeDirection(store, { style: "Painted wood.", palette: [], do: [], dont: [] }, by);
    await proposeFromIdeas(store, GENERIC_PROJECT, by);
    for (const name of ["desktop", "phone-390", "phone-360"]) {
      await browser.viewport(sized(name));
      await openList(`${ROWS} === 2`);
      assert.equal(await browser.evaluate("document.querySelectorAll('main .btn.approve').length"), 1);
      assert.ok(await browser.evaluate("document.documentElement.scrollWidth <= innerWidth"), name);
      assert.equal(
        await browser.evaluate(
          "new Set([...document.querySelectorAll('.idea-tabs a')].map((tab) => Math.round(tab.getBoundingClientRect().top))).size",
        ),
        1,
        `${name}: the tabs share one line`,
      );
      const stacked = await browser.evaluate<boolean>(
        `(() => { const [name, prompt] = ["name", "prompt"].map((part) => document.querySelector('.list-row [name="' + part + '"]').getBoundingClientRect()); return prompt.top >= name.bottom; })()`,
      );
      assert.equal(stacked, name !== "desktop", name);
    }
  });
});
