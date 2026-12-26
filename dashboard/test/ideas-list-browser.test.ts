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
const NAMES = "[...document.querySelectorAll('.list-row .list-name')].map((name) => name.textContent)";
const CREATED = "document.querySelector('.list-created')?.textContent";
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
  const tick = (name: string) => browser.clickAt(`.list-row[data-row="${rowOf(name).id}"] [name="tick"]`);
  const tickBoth = async () => {
    await tick("dock-props");
    await tick("storm-lamp");
    await browser.until(`${CREATE}.textContent === "Create 2 assets"`, "both ticked");
  };
  const openRows = async (count: number) => {
    await browser.open("about:blank", "true");
    await openList("document.querySelector('.list-fold')");
    await browser.evaluate(`document.querySelector(".list-fold").scrollIntoView({ block: "center" })`);
    await browser.clickAt(".list-fold");
    await browser.until(`${ROWS} === ${count}`, `${count} rows`);
  };
  const rowAt = (name: string) => `.list-row[data-row="${rowOf(name).id}"]`;
  const says = (row: string, words: string) =>
    browser.until(`document.querySelector('${row}')?.textContent.includes(${JSON.stringify(words)})`, words);
  const confirmCreate = async () => {
    await press("list-create");
    await browser.confirm("creating");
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
        fleet: { access: { secret_file: join(root, "secret") } },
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
    await openRows(4);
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
    await browser.until(`${NAMES}.includes("crates")`, "the refresh");
    assert.deepEqual(await tickedRows(), chosen);
    assert.equal(await browser.evaluate(`${CREATE}.textContent`), "Create 2 assets");
  });

  test("propose, untick, create: exactly the ticked rows become assets and link to them", async () => {
    const { crate, rope } = await dock();
    await openList("document.querySelector('.empty-state')");
    await press("list-propose");
    await browser.until(`${ROWS} === 2`, "two rows");
    assert.equal(readQueue(store).length, 0);
    assert.match(await browser.evaluate<string>(MAIN), /No direction is confirmed/);
    await tickBoth();
    await tick("storm-lamp");
    await browser.until(`${CREATE}.textContent === "Create 1 asset"`, "one ticked");
    await press("list-create");
    await browser.until("document.querySelector('dialog[open]')", "the question");
    const asked = await browser.evaluate<string>("document.querySelector('dialog[open]').textContent");
    assert.match(asked, /dock-props/);
    assert.doesNotMatch(asked, /storm-lamp/);
    await browser.confirm("creating");
    await browser.until(`/^1 asset of this list is created/.test(${CREATED})`, "the created line");
    assert.deepEqual(await browser.evaluate(NAMES), ["storm-lamp"]);
    assert.ok(await browser.evaluate(`document.querySelector('.list-created a[href$="/p/orchard/assets"]')`));
    assert.deepEqual(
      readQueue(store).flatMap(({ batch }) => batch.assets.map(({ id, brief }) => [id, brief?.entries])),
      [["dock-props", [crate.id, rope.id]]],
    );
    assert.deepEqual(
      readProposals(store).map(({ name, state }) => [name, state]),
      [
        ["dock-props", "created"],
        ["storm-lamp", "proposed"],
      ],
    );
    assert.equal(await browser.evaluate(`${CREATE}.disabled`), true, "nothing is ticked any more");
  });

  test("a row says its subject and pose, and carries them into the asset", async () => {
    const { crate, rope } = await dock();
    await proposeFromIdeas(store, GENERIC_PROJECT, by);
    const { id } = rowOf("dock-props");
    await editProposal(store, GENERIC_PROJECT, id, { kind: "creature", subject: rope.id });
    await openRows(2);
    await says(rowAt("dock-props"), "Subject: Rope. Keep the subject's pose");
    await editProposal(store, GENERIC_PROJECT, id, { pose: "four-legs" });
    await says(rowAt("dock-props"), "Subject: Rope. Rest pose on four legs");
    await tick("dock-props");
    await confirmCreate();
    await browser.until(CREATED, "the created line");
    const brief = readQueue(store)[0]?.batch.assets[0]?.brief;
    assert.deepEqual([brief?.subject, brief?.pose, brief?.entries], [rope.id, "four-legs", [rope.id, crate.id]]);
  });

  test("proposing again adds only new ideas and keeps an edited row", async () => {
    await dock();
    await proposeFromIdeas(store, GENERIC_PROJECT, by);
    await openRows(2);
    await editProposal(store, GENERIC_PROJECT, rowOf("storm-lamp").id, { prompt: "A lamp with a blue glass" });
    await written("Bell", "A brass bell");
    await press("list-propose");
    await browser.until(`${ROWS} === 3`, "the new row");
    assert.equal(rowOf("storm-lamp").prompt, "A lamp with a blue glass");
    await press("list-propose");
    await browser.until("/No new group or written idea/.test(document.body.textContent)", "nothing new");
    assert.equal(readProposals(store).length, 3);
  });

  const listed = async () => {
    await dock();
    await proposeFromIdeas(store, GENERIC_PROJECT, by);
    await openRows(2);
    await tickBoth();
  };

  test("an agent's change that was not on screen when Create was pressed is not created", async () => {
    await listed();
    await browser.evaluate(
      `(() => { const real = window.fetch; window.fetch = (url, init) => String(url).endsWith("/api/proposals") && !window.asked ? new Promise(() => {}) : real(url, init); })()`,
    );
    await editProposal(store, GENERIC_PROJECT, rowOf("storm-lamp").id, { prompt: "An agent's lamp" });
    await press("list-create");
    await browser.until("document.querySelector('dialog[open]')", "the question");
    await browser.evaluate("window.asked = true");
    await browser.confirm("creating");
    await says(rowAt("storm-lamp"), "changed since");
    await says(rowAt("storm-lamp"), "An agent's lamp");
    assert.deepEqual(
      readProposals(store).map(({ name, state }) => [name, state]),
      [
        ["dock-props", "created"],
        ["storm-lamp", "proposed"],
      ],
    );
  });

  test("a dismiss that gets no answer keeps the row and says so, and Create still works", async () => {
    await listed();
    await browser.evaluate(
      `(() => { window.real = window.fetch; window.fetch = (url, init) => String(url).includes("proposals/edit") ? Promise.reject(new TypeError("lost")) : window.real(url, init); })()`,
    );
    await browser.clickAt(`${rowAt("storm-lamp")} [data-action="list-dismiss"]`);
    await browser.until("document.querySelector('.toast.error')", "that it failed");
    await browser.until(`${ROWS} === 2 && !${CREATE}.disabled`, "both rows still there");
    await browser.evaluate("window.fetch = window.real");
    await confirmCreate();
    await browser.until(`/^2 assets/.test(${CREATED})`, "both assets");
  });

  test("one failed read does not keep the list behind", async () => {
    await listed();
    await browser.evaluate(
      `(() => { const real = window.fetch; window.fetch = (url, init) => /api\\/references$/.test(String(url)) && !init ? Promise.reject(new TypeError("lost")) : real(url, init); })()`,
    );
    await editProposal(store, GENERIC_PROJECT, rowOf("storm-lamp").id, { name: "lantern" });
    await browser.until(`${NAMES}.includes("lantern")`, "the new name");
  });

  test("a lost answer does not claim that nothing was created, and pressing twice asks once", async () => {
    await listed();
    await browser.evaluate(
      `(() => { const real = window.fetch; window.fetch = async (url, init) => { const answer = await real(url, init); if (String(url).includes("proposals/create")) throw new TypeError("lost"); return answer; }; })()`,
    );
    await browser.evaluate(`${CREATE}.click(); ${CREATE}.click()`);
    await browser.until("document.querySelector('dialog[open]')", "the question");
    assert.equal(await browser.evaluate("document.querySelectorAll('dialog[open]').length"), 1);
    await browser.clickAt('dialog[open] button[value="ok"]');
    await browser.until("/may exist already/.test(document.body.textContent)", "what is known");
    await browser.until(`/^2 assets/.test(${CREATED})`, "the created line");
  });

  test("focus goes to the new rows, and to what was created", async () => {
    await dock();
    await openList("document.querySelector('.empty-state')");
    await press("list-propose");
    await browser.until("document.activeElement?.matches('.list-row [name=\"tick\"]')", "focus on the first row");
    await tickBoth();
    await press("list-create");
    await browser.until("document.querySelector('dialog[open]')", "the question");
    await browser.clickAt('dialog[open] button[value="ok"]');
    await browser.until("document.activeElement?.matches('.list-created a')", "focus on the link");
    assert.match(
      await browser.evaluate<string>("document.querySelector('.action-reason').textContent"),
      /Every asset in the list is created/,
    );
  });

  test("a refusal goes away when its cause does, and an undo that fails says so", async () => {
    const { lamp } = await dock();
    await proposeFromIdeas(store, GENERIC_PROJECT, by);
    await openRows(2);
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
    await browser.until(`${ROWS} === 0`, "the row to leave");
    await browser.evaluate(
      `(() => { const real = window.fetch; window.fetch = (url, init) => String(url).includes("proposals/edit") ? Promise.reject(new TypeError("lost")) : real(url, init); })()`,
    );
    await browser.evaluate("[...document.querySelectorAll('.toast button')].at(-1).click()");
    await browser.until("document.querySelector('.toast.error')", "that the undo failed");
  });

  test("a row that names a draft idea says that creating needs it ready", async () => {
    const { rope } = await dock();
    await proposeFromIdeas(store, GENERIC_PROJECT, by);
    await editReference(store, rope.id, { state: "draft" });
    await openRows(2);
    await says(rowAt("dock-props"), "1 of its ideas is a draft: mark it ready before you create the asset");
  });

  test("a refused row says why on the row while the others are created", async () => {
    const { lamp } = await dock();
    await proposeFromIdeas(store, GENERIC_PROJECT, by);
    await openRows(2);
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

  test("dismiss can be undone", async () => {
    await dock();
    await proposeFromIdeas(store, GENERIC_PROJECT, by);
    await openRows(2);
    await browser.clickAt(`${rowAt("storm-lamp")} [data-action="list-dismiss"]`);
    await browser.until(`${ROWS} === 1`, "the row to leave");
    assert.equal(rowOf("storm-lamp").state, "dismissed");
    await browser.clickAt(".toast button");
    await browser.until(`${ROWS} === 2`, "the row back");
  });

  test("a store the pipeline does not own keeps Create off with one sentence and a link", async () => {
    await dock();
    await proposeFromIdeas(store, GENERIC_PROJECT, by);
    const marker = join(store, MARKER);
    renameSync(marker, `${marker}.away`);
    try {
      await openRows(2);
      assert.equal(await browser.evaluate(`${CREATE}.disabled`), true);
      const why = await browser.evaluate<string>("document.querySelector('.action-reason').textContent");
      assert.equal(why, "This project's store cannot take new assets yet. See Projects and storage");
      assert.ok(await browser.evaluate(`document.querySelector('.action-reason a[href$="/settings/projects"]')`));
    } finally {
      renameSync(`${marker}.away`, marker);
    }
  });

  test("one coral control, and at phone width a row stacks with nothing scrolling sideways", async () => {
    await dock();
    await proposeDirection(store, { style: "Painted wood.", palette: [], do: [], dont: [] }, by);
    await proposeFromIdeas(store, GENERIC_PROJECT, by);
    for (const name of ["desktop", "phone-390", "phone-360"]) {
      await browser.viewport(sized(name));
      await openRows(2);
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
        `(() => { const [name, prompt] = ["name", "prompt"].map((part) => document.querySelector('.list-row .list-' + part).getBoundingClientRect()); return prompt.top >= name.bottom; })()`,
      );
      assert.equal(stacked, name !== "desktop", name);
    }
  });
});
