import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { GENERIC_PROJECT } from "../../core/src/project/index.ts";
import { DIRECTION_FILE, proposeDirection } from "../../core/src/references/direction.ts";
import { addReference, editReference, readLibrary, removeReference } from "../../core/src/references/library.ts";
import { editProposal, proposeFromIdeas } from "../../core/src/references/proposals.ts";
import { PROPOSALS_FILE, readProposals } from "../../core/src/references/proposals-file.ts";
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
  const tick = (name: string) => browser.clickAt(field(name, "tick"));
  const tickBoth = async () => {
    await tick("dock-props");
    await tick("storm-lamp");
    await browser.until(`${CREATE}.textContent === "Create 2 assets"`, "both ticked");
  };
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
    for (const folder of [join("_pipeline", "queue"), "dock-props", "cargo", "storm-lamp", "lamp"])
      rmSync(join(store, folder), { recursive: true, force: true });
    await browser.viewport(sized("desktop"));
  });

  test("with nothing ready the tab says what is missing and proposes nothing", async () => {
    await addReference(store, { title: "Unsure", note: "Maybe", by });
    await openList("document.querySelector('.empty-state')");
    assert.match(await browser.evaluate<string>(MAIN), /Mark at least one idea ready/);
    assert.equal(await browser.evaluate(`document.querySelector('[data-action="list-propose"]').disabled`), true);
  });

  test("no row starts ticked, Create says how many are ticked, and a refresh keeps the ticks", async () => {
    await dock();
    await written("Lantern", "A brass lantern");
    await written("Rope coil", "A coil of thick rope");
    await proposeFromIdeas(store, GENERIC_PROJECT, by);
    await openList(`${ROWS} === 4`);
    const tickedRows = () =>
      browser.evaluate(`[...document.querySelectorAll('.list-row [name="tick"]:checked')].map(({ id }) => id).sort()`);
    assert.deepEqual(await tickedRows(), []);
    assert.equal(await browser.evaluate(`${CREATE}.disabled`), true);
    assert.equal(await browser.evaluate(`${CREATE}.textContent`), "Create assets");
    assert.equal(
      await browser.evaluate("document.querySelector('.action-reason').textContent"),
      "Tick an asset to create it.",
    );

    await tick("lantern");
    await tick("rope-coil");
    await browser.until(`${CREATE}.textContent === "Create 2 assets"`, "two ticked");
    assert.equal(await browser.evaluate(`${CREATE}.disabled`), false);
    const chosen = ["lantern", "rope-coil"].map((name) => `tick-${rowOf(name).id}`).sort();

    await editProposal(store, GENERIC_PROJECT, rowOf("dock-props").id, { name: "crates" });
    await browser.until(
      `[...document.querySelectorAll('.list-row [name="name"]')].some((x) => x.value === "crates")`,
      "the refresh",
    );
    assert.deepEqual(await tickedRows(), chosen);
    assert.equal(await browser.evaluate(`${CREATE}.textContent`), "Create 2 assets");
  });

  test("propose, edit, untick, create: exactly the ticked rows become assets and link to them", async () => {
    const { crate, rope } = await dock();
    await openList("document.querySelector('.empty-state')");
    await press("list-propose");
    await browser.until(`${ROWS} === 2`, "two rows");
    assert.equal(readQueue(store).length, 0);
    assert.match(await browser.evaluate<string>(MAIN), /No direction is confirmed/);
    await tickBoth();

    await retype(field("dock-props", "name"), "cargo");
    await tick("storm-lamp");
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

  test("a row's subject is chosen with its ideas, shown on the row and carried into the asset", async () => {
    const { crate, rope } = await dock();
    await proposeFromIdeas(store, GENERIC_PROJECT, by);
    await openList(`${ROWS} === 2`);
    const row = `.list-row[data-row="${rowOf("dock-props").id}"]`;
    const chooseSubject = async (id: string) => {
      await browser.clickAt(`${row} [data-action="list-ideas"]`);
      await browser.until("document.querySelector('dialog[open] [name=\"subject\"]')", "the subject field");
      await browser.evaluate(`document.querySelector('dialog[open] [name="subject"]').value = ${JSON.stringify(id)}`);
      await browser.clickAt('dialog[open] button[value="ok"]');
    };
    await chooseSubject(rope.id);
    await browser.until(`/Subject: Rope/.test(document.querySelector('${row}').textContent)`, "the subject on the row");
    await chooseSubject("");
    await browser.until(`!/Subject:/.test(document.querySelector('${row}').textContent)`, "no subject");
    assert.equal(rowOf("dock-props").subject, undefined);
    await chooseSubject(rope.id);
    await browser.until(`/Subject: Rope/.test(document.querySelector('${row}').textContent)`, "the subject again");
    await tick("dock-props");
    await press("list-create");
    await browser.until("document.querySelector('dialog[open]')", "the question");
    await browser.clickAt('dialog[open] button[value="ok"]');
    await browser.until(`document.querySelector('.list-row a[href*="asset=dock-props"]')`, "the asset");
    const brief = readQueue(store)[0]?.batch.assets[0]?.brief;
    assert.deepEqual([brief?.subject, brief?.entries], [rope.id, [rope.id, crate.id]]);
  });

  test("a creature's row carries the pose chosen with its subject into the asset", async () => {
    const { rope } = await dock();
    await proposeFromIdeas(store, GENERIC_PROJECT, by);
    await editProposal(store, GENERIC_PROJECT, rowOf("dock-props").id, { kind: "creature", subject: rope.id });
    await openList(`${ROWS} === 2`);
    const row = `.list-row[data-row="${rowOf("dock-props").id}"]`;
    const says = (words: string) =>
      browser.until(`document.querySelector('${row}').textContent.includes(${JSON.stringify(words)})`, words);
    await says("Subject: Rope. Keep the subject's pose");
    await browser.clickAt(`${row} [data-action="list-ideas"]`);
    await browser.until("document.querySelector('dialog[open] [name=\"pose\"]')?.checkVisibility()", "the pose field");
    await browser.evaluate(`document.querySelector('dialog[open] [name="pose"]').value = "four-legs"`);
    await browser.clickAt('dialog[open] button[value="ok"]');
    await says("Subject: Rope. Rest pose on four legs");
    await tick("dock-props");
    await press("list-create");
    await browser.until("document.querySelector('dialog[open]')", "the question");
    await browser.clickAt('dialog[open] button[value="ok"]');
    await browser.until(`document.querySelector('.list-row a[href*="asset=dock-props"]')`, "the asset");
    assert.equal(readQueue(store)[0]?.batch.assets[0]?.brief?.pose, "four-legs");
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
    await browser.until("/No new group or written idea/.test(document.body.textContent)", "nothing new");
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
    await browser.until("document.querySelector('.list-row .list-why')", "the reason");
    assert.equal(await browser.evaluate(`document.querySelector(${JSON.stringify(name)}).value`), "!!!");
    await tick("storm-lamp");
    await press("list-create");
    await browser.until("/Correct the marked/.test(document.body.textContent)", "why nothing is created");
    assert.equal(readQueue(store).length, 0);
  });

  const slow = (part: string, ms: number) =>
    browser.evaluate(
      `(() => { const real = window.fetch; window.fetch = async (url, init) => { const answer = await real(url, init); if (String(url).includes(${JSON.stringify(part)})) await new Promise((done) => setTimeout(done, ${ms})); return answer; }; })()`,
    );
  const later = (ms: number) => new Promise((done) => setTimeout(done, ms));

  test("a refused name typed while another field is saved still says why", async () => {
    await dock();
    await proposeFromIdeas(store, GENERIC_PROJECT, by);
    await openList(`${ROWS} === 2`);
    await slow("/api/proposals/edit", 500);
    await retype(field("storm-lamp", "prompt"), "A lamp on a hook");
    const name = field("storm-lamp", "name");
    await retype(name, "!!!");
    await later(900);
    assert.equal(rowOf("storm-lamp").prompt, "A lamp on a hook");
    await browser.key("Tab");
    await browser.until("document.querySelector('.list-row .list-why')", "the reason");
    assert.equal(await browser.evaluate(`document.querySelector(${JSON.stringify(name)}).value`), "!!!");
  });
  const listed = async () => {
    await dock();
    await proposeFromIdeas(store, GENERIC_PROJECT, by);
    await openList(`${ROWS} === 2`);
    await tickBoth();
  };

  test("a refused name still stops Create after another field of the row was saved", async () => {
    await listed();
    await slow("proposals/edit", 500);
    const { id } = rowOf("storm-lamp");
    await retype(`.list-row[data-row="${id}"] [name="name"]`, "!!!");
    await retype(`.list-row[data-row="${id}"] [name="prompt"]`, "A lamp on a hook");
    await press("list-create");
    await browser.until("/Correct the marked/.test(document.body.textContent)", "why nothing is created");
    await later(800);
    assert.equal(readQueue(store).length, 0);
    assert.equal(await browser.evaluate("document.querySelector('dialog[open]')"), null);
    assert.ok(await browser.evaluate(`document.querySelector('.list-row[data-row="${id}"] .list-why')`));
  });

  test("an agent's change that was not on screen when Create was pressed is not created", async () => {
    await listed();
    const { id } = rowOf("storm-lamp");
    await editProposal(store, GENERIC_PROJECT, id, { prompt: "An agent's lamp" });
    await retype(`.list-row[data-row="${id}"] [name="name"]`, "lamp");
    await press("list-create");
    await browser.until("document.querySelector('dialog[open]')", "the question");
    await browser.clickAt('dialog[open] button[value="ok"]');
    await browser.until(
      `/changed since/.test(document.querySelector('.list-row[data-row="${id}"] .list-why')?.textContent)`,
      "the reason",
    );
    assert.deepEqual(
      readProposals(store).map(({ name, state }) => [name, state]),
      [
        ["dock-props", "created"],
        ["lamp", "proposed"],
      ],
    );
    assert.equal(
      await browser.evaluate(`document.querySelector('.list-row[data-row="${id}"] [name="prompt"]').value`),
      "An agent's lamp",
    );
  });

  test("after a lost connection Create saves the typed text again, and a failed dismiss does not block it", async () => {
    await listed();
    const { id } = rowOf("storm-lamp");
    await browser.evaluate(
      `(() => { window.real = window.fetch; window.fetch = (url, init) => String(url).includes("proposals/edit") ? Promise.reject(new TypeError("lost")) : window.real(url, init); })()`,
    );
    await retype(`.list-row[data-row="${id}"] [name="prompt"]`, "A lamp on a hook");
    await browser.clickAt(`.list-row[data-row="${id}"] [data-action="list-dismiss"]`);
    await browser.until(`document.querySelector('.list-row[data-row="${id}"] .list-why')`, "the reason");
    await later(200);
    await browser.evaluate("window.fetch = window.real");
    await press("list-create");
    await browser.until("document.querySelector('dialog[open]')", "the question");
    await browser.clickAt('dialog[open] button[value="ok"]');
    await browser.until("document.querySelectorAll('.list-row a[href*=\"asset=\"]').length === 2", "both assets");
    assert.equal(rowOf("storm-lamp").prompt, "A lamp on a hook");
  });

  test("rows cannot be edited between pressing Create and the question", async () => {
    await listed();
    await slow("proposals/edit", 600);
    const at = field("storm-lamp", "prompt");
    await retype(at, "A lamp on a hook");
    await press("list-create");
    await browser.until(`document.querySelector(${JSON.stringify(at)}).disabled`, "the rows to be off");
    await browser.until("document.querySelector('dialog[open]')", "the question");
    await browser.key("Escape");
    await browser.until(
      `!document.querySelector('dialog[open]') && !document.querySelector(${JSON.stringify(at)}).disabled`,
      "the rows back on",
    );
    assert.equal(rowOf("storm-lamp").prompt, "A lamp on a hook");
    await browser.until(`document.activeElement === ${CREATE}`, "focus back on Create");
  });

  test("text put back as it was does not hide a later change", async () => {
    await listed();
    const { id, prompt } = rowOf("storm-lamp");
    const at = `.list-row[data-row="${id}"] [name="prompt"]`;
    await retype(at, "x");
    await retype(at, prompt);
    await browser.key("Tab");
    await editProposal(store, GENERIC_PROJECT, id, { prompt: "An agent's lamp" });
    await browser.until(
      `document.querySelector(${JSON.stringify(at)}).value === "An agent's lamp"`,
      "the agent's text",
    );
  });

  test("one failed read does not keep the list behind", async () => {
    await listed();
    await browser.evaluate(
      `(() => { const real = window.fetch; window.fetch = (url, init) => /api\\/references$/.test(String(url)) && !init ? Promise.reject(new TypeError("lost")) : real(url, init); })()`,
    );
    await editProposal(store, GENERIC_PROJECT, rowOf("storm-lamp").id, { name: "lantern" });
    await browser.until(
      "[...document.querySelectorAll('.list-row [name=\"name\"]')].some((x) => x.value === 'lantern')",
      "the new name",
    );
  });

  test("a lost answer does not claim that nothing was created, and pressing twice asks once", async () => {
    await listed();
    await browser.evaluate(
      `(() => { const real = window.fetch; window.fetch = async (url, init) => { const answer = await real(url, init); if (String(url).includes("proposals/edit")) await new Promise((done) => setTimeout(done, 400)); if (String(url).includes("proposals/create")) throw new TypeError("lost"); return answer; }; })()`,
    );
    await retype(field("storm-lamp", "prompt"), "A lamp on a hook");
    await press("list-create");
    await browser.evaluate(`${CREATE}.click()`);
    await browser.until("document.querySelector('dialog[open]')", "the question");
    await later(600);
    assert.equal(await browser.evaluate("document.querySelectorAll('dialog[open]').length"), 1);
    await browser.clickAt('dialog[open] button[value="ok"]');
    await browser.until("/may exist already/.test(document.body.textContent)", "what is known");
    await browser.until("document.querySelectorAll('.list-row a[href*=\"asset=\"]').length === 2", "the created rows");
  });

  test("focus goes to the new rows, and to what was created", async () => {
    await dock();
    await openList("document.querySelector('.empty-state')");
    await press("list-propose");
    await browser.until("document.activeElement?.matches('.list-row [name=\"name\"]')", "focus on the first row");
    await tickBoth();
    await press("list-create");
    await browser.until("document.querySelector('dialog[open]')", "the question");
    await browser.clickAt('dialog[open] button[value="ok"]');
    await browser.until("document.activeElement?.matches('.list-row a[href*=\"asset=\"]')", "focus on the link");
    assert.match(
      await browser.evaluate<string>("document.querySelector('.action-reason').textContent"),
      /Every asset in the list is created/,
    );
  });

  test("a refusal goes away when its cause does, and an undo that fails says so", async () => {
    const { lamp } = await dock();
    await proposeFromIdeas(store, GENERIC_PROJECT, by);
    await openList(`${ROWS} === 2`);
    await tickBoth();
    const { id } = rowOf("storm-lamp");
    await editReference(store, lamp.id, { state: "draft" });
    await press("list-create");
    await browser.until("document.querySelector('dialog[open]')", "the question");
    await browser.clickAt('dialog[open] button[value="ok"]');
    const why = `document.querySelector('.list-row[data-row="${id}"] .list-why')`;
    await browser.until(`/is a draft/.test(${why}?.textContent)`, "the reason");
    await editReference(store, lamp.id, { state: "ready" });
    await browser.until(`!${why}`, "the reason to leave");
    await browser.clickAt(`.list-row[data-row="${id}"] [data-action="list-dismiss"]`);
    await browser.until(`${ROWS} === 1`, "the row to leave");
    await browser.evaluate(
      `(() => { const real = window.fetch; window.fetch = (url, init) => String(url).includes("proposals/edit") ? Promise.reject(new TypeError("lost")) : real(url, init); })()`,
    );
    await browser.evaluate("[...document.querySelectorAll('.toast button')].at(-1).click()");
    await browser.until("document.querySelector('.toast.error')", "that the undo failed");
  });

  test("a row keeps its draft ideas when its ideas are changed, and says creating needs them ready", async () => {
    const { crate, rope, lamp } = await dock();
    await proposeFromIdeas(store, GENERIC_PROJECT, by);
    await editProposal(store, GENERIC_PROJECT, rowOf("dock-props").id, { subject: rope.id });
    await editReference(store, rope.id, { state: "draft" });
    await openList(`${ROWS} === 2`);
    const row = `.list-row[data-row="${rowOf("dock-props").id}"]`;
    assert.match(
      await browser.evaluate<string>(`document.querySelector('${row}').textContent`),
      /1 of its ideas is a draft: mark it ready before you create the asset/,
    );
    await browser.clickAt(`${row} [data-action="list-ideas"]`);
    await browser.until("document.querySelector('dialog[open].new-asset')", "the ideas to choose from");
    assert.match(
      await browser.evaluate<string>("document.querySelector('dialog[open]').textContent"),
      /Rope \(draft\)/,
    );
    await browser.clickAt(`dialog[open] input[value="${lamp.id}"]`);
    await browser.clickAt('dialog[open] button[value="ok"]');
    await browser.until("!document.querySelector('dialog[open]')", "the choice to close");
    await browser.until(`document.querySelector('${row}').dataset.entries.split(" ").length === 3`, "the three ideas");
    assert.deepEqual([...rowOf("dock-props").entries].sort(), [crate.id, rope.id, lamp.id].sort());
    assert.equal(rowOf("dock-props").subject, rope.id);
  });

  test("a refused row says why on the row while the others are created", async () => {
    const { lamp } = await dock();
    await proposeFromIdeas(store, GENERIC_PROJECT, by);
    await openList(`${ROWS} === 2`);
    await tickBoth();
    await removeReference(store, lamp.id);
    await browser.until(
      "/no longer on the board/.test(document.querySelector('main').textContent)",
      "the missing idea",
    );
    await press("list-create");
    await browser.until("document.querySelector('dialog[open]')", "the question");
    await browser.clickAt('dialog[open] button[value="ok"]');
    await browser.until("/no entry/.test(document.querySelector('.list-row .list-why')?.textContent)", "the reason");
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
