import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { GENERIC_PROJECT } from "../../core/src/project/index.ts";
import { dismissProposals, proposeAssets } from "../../core/src/references/proposals.ts";
import { PROPOSALS_FILE, readProposals } from "../../core/src/references/proposals-file.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { answer, emptyProject, fileOf, type Side } from "./command-support.ts";
import { startDashboard } from "./dashboard-server.ts";
import { BIG, bigIdeasStore, drawnByHand } from "./ideas-store.ts";

const chromium = findChromium();
const sized = (name: string) => VIEWPORTS.find((v) => v.name === name) as Viewport;
const SECRET = "s3cret-for-the-families";
const CHAT = ["--session", "evening chat"];
const SIDEWAYS = "document.documentElement.scrollWidth - document.documentElement.clientWidth";
const CREATE = `document.querySelector('[data-action="list-create"]')`;
const NAMES = "[...document.querySelectorAll('.list-row .list-name')].map((name) => name.textContent)";
const FAMILIES =
  "[...document.querySelectorAll('.list-family')].map((one) => [one.querySelector('.list-family-name').textContent, one.querySelector('.list-count').textContent, one.querySelector('.list-fold').getAttribute('aria-expanded')])";
const family = (name: string) => `.list-family[data-family="${name}"]`;
const skip = chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks";

type Row = { id: string; name: string; state: string };

describe("the Asset list tab groups the wanted assets by family", { skip }, () => {
  let browser: Browser;
  let server: ChildProcess;
  let at: Side;
  let list: string;
  let glass: { id: string; short: string };
  let plank: { id: string; short: string };
  const addIdea = (title: string) =>
    answer<{ id: string; short: string }>(at, "idea", "add", "--title", title, "--note", title);
  const stored = () => readProposals(at.world.store);
  const rowOf = (name: string) => {
    const row = stored().findLast((one) => one.name === name);
    assert.ok(row, `a row named ${name}`);
    return row;
  };
  const wanted = () =>
    stored()
      .filter(({ state }) => state === "proposed")
      .map(({ name }) => name);
  const openList = async () => {
    await browser.open("about:blank", "true");
    await browser.open(list, "document.querySelector('.list-family')");
  };
  const holdTheRefresh = () =>
    browser.evaluate(
      `(() => { const real = window.fetch; window.fetch = (url, init) => String(url).endsWith("/api/proposals") ? new Promise(() => {}) : real(url, init); })()`,
    );
  const openFamily = async (name: string) => {
    await browser.clickAt(`${family(name)} .list-fold`);
    await browser.until(`document.querySelector('${family(name)} .list-row')`, "the opened family");
  };
  const search = async (words: string) => {
    await browser.clickAt("#list-search");
    await browser.evaluate("document.querySelector('#list-search').select()");
    await browser.type(words);
  };

  before(async () => {
    at = emptyProject();
    const secret = fileOf("secret", SECRET);
    const config = JSON.parse(readFileSync(at.config, "utf8"));
    writeFileSync(at.config, JSON.stringify({ ...config, fleet: { access: { secret_file: secret } } }));
    glass = addIdea("Green glass");
    plank = addIdea("Plank");
    const dashboard = await startDashboard(["--config", at.config]);
    server = dashboard.server;
    list = `${dashboard.base}/p/demo/ideas?tab=assets`;
    browser = await Browser.launch(chromium as string);
    await browser.open(list, "document.querySelector('main h1')");
    await browser.evaluate(`localStorage.setItem("thurcast-fleet-secret", ${JSON.stringify(JSON.stringify(SECRET))})`);
  });

  after(async () => {
    await browser?.close();
    server?.kill();
  });

  beforeEach(async () => {
    rmSync(join(at.world.store, PROPOSALS_FILE), { force: true });
    const rows = [
      { name: "lantern", prompt: "A brass lantern", family: "Lights", entries: [glass.id], ends_as: "3d" as const },
      { name: "candle", family: "Lights", ends_as: "2d" as const },
      { name: "rope-coil", family: "Dock", entries: [plank.id] },
      { name: "net" },
    ].map((row) => ({ kind: "prop", prompt: "A harbour prop", entries: [], ...row }));
    await proposeAssets(at.world.store, GENERIC_PROJECT, rows, "agent evening chat");
    await browser.viewport(sized("desktop"));
  });

  test("families start folded with their counts, and nothing starts ticked", async () => {
    await openList();
    assert.deepEqual(await browser.evaluate(FAMILIES), [
      ["Dock", "1", "false"],
      ["Lights", "2", "false"],
      ["no family", "1", "false"],
    ]);
    assert.deepEqual(await browser.evaluate(NAMES), []);
    assert.equal(await browser.evaluate("document.querySelectorAll('.list-family :checked').length"), 0);
    assert.equal(await browser.evaluate(`${CREATE}.disabled`), true);
  });

  test("a row is read, not typed, and its idea opens from its short name", async () => {
    await openList();
    await openFamily("Lights");
    const row = `document.getElementById("row-${rowOf("lantern").id}")`;
    assert.deepEqual(
      await browser.evaluate(
        `["name", "kind", "prompt", "type"].map((part) => ${row}.querySelector('.list-' + part).textContent)`,
      ),
      ["lantern", "prop", "A brass lantern", "3D"],
    );
    assert.match(await browser.evaluate<string>(`${row}.textContent`), /proposed by .*evening chat/);
    assert.match(await browser.evaluate<string>(`${row}.textContent`), /is a draft: mark it ready/);
    assert.equal(
      await browser.evaluate(
        "document.querySelectorAll('.list-row :is(select, textarea, input:not([type=checkbox]))').length",
      ),
      0,
    );
    await browser.evaluate(`getSelection().selectAllChildren(${row}.querySelector('.list-name'))`);
    assert.equal(await browser.evaluate("getSelection().toString()"), "lantern");
    assert.equal(await browser.evaluate(`${row}.querySelector('.list-from a').textContent`), glass.short);
    await browser.evaluate(`${row}.querySelector('.list-from a').click()`);
    await browser.until("document.querySelector('.idea-panel')", "the idea");
    assert.equal(await browser.evaluate("new URLSearchParams(location.search).get('idea')"), glass.id);
  });

  test("what asset edit-proposal changes shows on the row within the refresh", async () => {
    await openList();
    await openFamily("Lights");
    const { id } = rowOf("lantern");
    const change = ["--name", "oil-lamp", "--prompt", "An oil lamp", "--kind", "creature", "--use", plank.id];
    answer(at, "asset", "edit-proposal", id, ...change);
    await browser.until(`${NAMES}.includes("oil-lamp")`, "the new name");
    const text = await browser.evaluate<string>(`document.getElementById("row-${id}").textContent`);
    for (const words of ["An oil lamp", "creature", plank.short]) assert.ok(text.includes(words), words);
  });

  test("a row copies its name and ID for the chat", async () => {
    await openList();
    await openFamily("Dock");
    await browser.evaluate("navigator.clipboard.writeText = async (text) => { window.copied = text; }");
    await browser.clickAt(`${family("Dock")} [data-action="list-copy"]`);
    await browser.until("window.copied", "the copy");
    assert.equal(await browser.evaluate("window.copied"), `Wanted asset rope-coil (row ${rowOf("rope-coil").id}): `);
  });

  test("a tick on a family takes all its rows, and the next one takes none", async () => {
    await openList();
    await browser.clickAt(`${family("Lights")} [name="tick-family"]`);
    await browser.until(`${CREATE}.textContent === "Create 2 assets"`, "two ticked");
    assert.deepEqual((await browser.evaluate<string[][]>(FAMILIES))[1], ["Lights", "2, 2 ticked", "false"]);
    await openFamily("Lights");
    await browser.clickAt(`#tick-${rowOf("candle").id}`);
    await browser.until(`${CREATE}.textContent === "Create 1 asset"`, "one ticked");
    assert.equal(
      await browser.evaluate(`document.querySelector('${family("Lights")} [name="tick-family"]').checked`),
      false,
    );
    await browser.clickAt(`${family("Lights")} [name="tick-family"]`);
    await browser.until(`${CREATE}.textContent === "Create 2 assets"`, "both again");
    await browser.clickAt(`${family("Lights")} [name="tick-family"]`);
    await browser.until(`${CREATE}.disabled`, "none ticked");
  });

  test("a family refused for its draft idea opens and says why on the row", async () => {
    await openList();
    await browser.clickAt(`${family("Dock")} [name="tick-family"]`);
    await browser.until(`!${CREATE}.disabled`, "the tick");
    await browser.clickAt('[data-action="list-create"]');
    await browser.confirm("creating");
    await browser.until(
      `/draft/.test(document.querySelector('${family("Dock")} .list-why')?.textContent)`,
      "the reason",
    );
  });

  test("a family is dismissed at once, and Undo brings all of it back", async () => {
    await openList();
    await browser.clickAt(`${family("Lights")} [data-action="list-dismiss-family"]`);
    await browser.until(`!document.querySelector('${family("Lights")}')`, "the family to leave");
    assert.deepEqual(wanted(), ["rope-coil", "net"]);
    await browser.until("/2 assets of Lights dismissed/.test(document.body.textContent)", "what was done");
    await browser.evaluate("[...document.querySelectorAll('.toast button')].at(-1).click()");
    await browser.until(`document.querySelector('${family("Lights")}')`, "the family back");
    assert.deepEqual(wanted(), ["lantern", "candle", "rope-coil", "net"]);
  });

  test("a family's Undo goes past a name taken since, says which stays dismissed and offers it again", async () => {
    await openList();
    await browser.clickAt(`${family("Lights")} [data-action="list-dismiss-family"]`);
    await browser.until(`!document.querySelector('${family("Lights")}')`, "the family to leave");
    const taken = { name: "lantern", kind: "prop", prompt: "Another lantern", entries: [] };
    const { added } = await proposeAssets(at.world.store, GENERIC_PROJECT, [taken], "agent evening chat");
    await browser.evaluate("[...document.querySelectorAll('.toast button')].at(-1).click()");
    await browser.until(`document.querySelector('${family("Lights")}')`, "the rest of the family");
    await browser.until("/lantern stays dismissed.*already wanted/.test(document.body.textContent)", "the reason");
    await dismissProposals(at.world.store, { ids: added.map(({ id }) => id) });
    await browser.evaluate("document.querySelector('.toast.error button').click()");
    await browser.until(
      `document.querySelector('${family("Lights")} .list-count')?.textContent === "2"`,
      "all of the family",
    );
  });

  test("a family's dismiss goes past a row that became an asset, and says so", async () => {
    await openList();
    await holdTheRefresh();
    drawnByHand(at, "lantern");
    try {
      await browser.clickAt(`${family("Lights")} [data-action="list-dismiss-family"]`);
      await browser.until("/lantern.*already exists/.test(document.querySelector('.toast.error')?.textContent)", "why");
      await browser.until("/1 of 2 assets dismissed/.test(document.body.textContent)", "what was done");
      assert.deepEqual(wanted(), ["rope-coil", "net"]);
    } finally {
      rmSync(join(at.world.store, "lantern"), { recursive: true });
    }
  });

  test("a refused row that left the list says why in the message", async () => {
    await openList();
    await openFamily("");
    await browser.clickAt(`#tick-${rowOf("net").id}`);
    await browser.clickAt('[data-action="list-create"]');
    await browser.until("document.querySelector('dialog[open]')", "the question");
    await dismissProposals(at.world.store, { ids: [rowOf("net").id] });
    await browser.confirm("creating");
    await browser.until("/net changed since/.test(document.querySelector('.toast.error')?.textContent)", "why");
  });

  const answersLost = (after: string) =>
    browser.evaluate(
      `(() => { const real = window.fetch; window.asked = 0; window.fetch = async (url, init) => { if (!String(url).includes("proposals/edit")) return real(url, init); window.asked++; ${after} throw new TypeError("lost"); }; window.answersBack = () => { window.fetch = real; }; })()`,
    );

  test("a lost connection stops a family's dismiss at its first row", async () => {
    await openList();
    await answersLost("");
    await browser.clickAt(`${family("Lights")} [data-action="list-dismiss-family"]`);
    await browser.until("/gave no answer/.test(document.querySelector('.toast.error')?.textContent)", "why");
    assert.equal(await browser.evaluate("window.asked"), 1);
    assert.equal(
      await browser.evaluate("document.activeElement.dataset.action"),
      "list-dismiss-family",
      "the focus stays where it can be tried again",
    );
    assert.deepEqual(wanted(), ["lantern", "candle", "rope-coil", "net"]);
  });

  test("a dismiss whose answer was lost says so and can be undone", async () => {
    await openList();
    await answersLost("await real(url, init);");
    await browser.clickAt(`${family("Dock")} [data-action="list-dismiss-family"]`);
    await browser.until("/rope-coil may be dismissed already/.test(document.body.textContent)", "what is known");
    await browser.until(`!document.querySelector('${family("Dock")}')`, "the row to leave");
    await browser.evaluate("window.answersBack()");
    await browser.evaluate("document.querySelector('.toast.error button').click()");
    await browser.until(`document.querySelector('${family("Dock")}')`, "the row back");
  });

  test("Create leaves the focus in the search when the person went there", async () => {
    await openList();
    await browser.clickAt(`${family("Dock")} [name="tick-family"]`);
    await browser.until(`!${CREATE}.disabled`, "the tick");
    await browser.evaluate(
      `(() => { const real = window.fetch; window.fetch = async (url, init) => { const answer = await real(url, init); if (String(url).includes("proposals/create")) await new Promise((done) => setTimeout(done, 500)); return answer; }; })()`,
    );
    await browser.clickAt('[data-action="list-create"]');
    await browser.confirm("creating");
    await browser.until(`${CREATE}.textContent === "Working…"`, "the work to start");
    await browser.clickAt("#list-search");
    await browser.until("/the row says why/.test(document.body.textContent)", "the end of it");
    assert.equal(await browser.evaluate("document.activeElement.id"), "list-search");
  });

  test("dismissing a family leaves the focus beside it, and never takes it from the search", async () => {
    await openList();
    await browser.clickAt(`${family("Lights")} [data-action="list-dismiss-family"]`);
    await browser.until(`!document.querySelector('${family("Lights")}')`, "the family to leave");
    const focused = "document.activeElement.closest('.list-family')?.dataset.family";
    await browser.until(`${focused} === ""`, "the focus on the next family");
    await browser.evaluate(
      `(() => { const real = window.fetch; window.fetch = async (url, init) => { const answer = await real(url, init); if (String(url).includes("proposals/edit")) await new Promise((done) => setTimeout(done, 400)); return answer; }; })()`,
    );
    await browser.clickAt(`${family("Dock")} [data-action="list-dismiss-family"]`);
    await browser.clickAt("#list-search");
    await browser.until(`!document.querySelector('${family("Dock")}')`, "the second family to leave");
    assert.equal(await browser.evaluate("document.activeElement.id"), "list-search");
  });

  test("a search by name, family or idea opens the families that match, and clearing it folds them", async () => {
    await openList();
    for (const [words, names] of [
      ["cand", ["candle"]],
      ["LIGHTS", ["lantern", "candle"]],
      ["green gl", ["lantern"]],
      [plank.short, ["rope-coil"]],
    ] as const) {
      await search(words);
      await browser.until(`JSON.stringify(${NAMES}) === ${JSON.stringify(JSON.stringify(names))}`, words);
    }
    await browser.clickAt(".list-fold");
    await browser.until(`${NAMES}.length === 0`, "the family folded by hand");
    await search("no such thing");
    await browser.until("/No wanted asset matches/.test(document.body.textContent)", "no match");
    await browser.evaluate("document.querySelector('#list-search').select()");
    await browser.key("Backspace", 0, ["deleteBackward"]);
    await browser.until(`${FAMILIES}.length === 3`, "every family");
    assert.deepEqual(await browser.evaluate(NAMES), []);
  });

  test("a search limits what a family's tick and dismiss take to the rows it shows", async () => {
    await openList();
    await search("candle");
    await browser.until(`${NAMES}.length === 1`, "the match");
    await browser.clickAt(`${family("Lights")} [name="tick-family"]`);
    await browser.until(`${CREATE}.textContent === "Create 1 asset"`, "one ticked");
    await browser.clickAt(`${family("Lights")} [data-action="list-dismiss-family"]`);
    await browser.until(`${NAMES}.length === 0`, "the match to leave");
    assert.deepEqual(wanted(), ["lantern", "rope-coil", "net"]);
  });

  test("a link to a row opens its family, which can be folded again", async () => {
    const { id } = rowOf("lantern");
    await browser.open("about:blank", "true");
    await browser.open(`${list}#row-${id}`, `document.getElementById("row-${id}")`);
    await browser.until(
      `document.getElementById("row-${id}").getBoundingClientRect().bottom <= innerHeight`,
      "the row",
    );
    assert.deepEqual(
      (await browser.evaluate<string[][]>(FAMILIES)).map(([, , open]) => open),
      ["false", "true", "false"],
    );
    await browser.clickAt(`${family("Lights")} .list-fold`);
    await browser.until(`${NAMES}.length === 0`, "the family folded");
  });

  test("a row named in the address of the open page comes on the screen", async () => {
    await browser.viewport({ ...sized("desktop"), height: 420 });
    await openList();
    const id = rowOf("net").id;
    await browser.evaluate(`location.hash = "row-${id}"`);
    await browser.until(
      `document.getElementById("row-${id}")?.getBoundingClientRect().bottom <= innerHeight`,
      "the row",
    );
    assert.ok((await browser.evaluate<number>("scrollY")) > 0);
  });

  test("a refresh keeps the ticks, the opened families, the search and the focus", async () => {
    await openList();
    await openFamily("Lights");
    await browser.clickAt(`#tick-${rowOf("candle").id}`);
    await search("a");
    answer(at, "asset", "edit-proposal", rowOf("net").id, "--name", "sail");
    await browser.until(`${NAMES}.includes("sail")`, "the refresh");
    assert.equal(await browser.evaluate("document.activeElement.id"), "list-search");
    assert.equal(await browser.evaluate("document.activeElement.value"), "a");
    assert.equal(await browser.evaluate(`${CREATE}.textContent`), "Create 1 asset");
    await browser.key("Backspace", 0, ["deleteBackward"]);
    await browser.until(`${NAMES}.length === 2`, "only the family opened by hand");
  });
});

describe("the Asset list tab of a large project", { skip }, () => {
  let browser: Browser;
  let server: ChildProcess;
  let at: Side;
  let list: string;

  before(async () => {
    at = await bigIdeasStore();
    const dashboard = await startDashboard(["--config", at.config]);
    server = dashboard.server;
    list = `${dashboard.base}/p/demo/ideas?tab=assets`;
    browser = await Browser.launch(chromium as string);
  });

  after(async () => {
    await browser?.close();
    server?.kill();
  });

  for (const [name, most] of [
    ["desktop", 3_200],
    ["phone-390", 11_000],
  ] as const)
    test(`opens at most ${most} px tall at ${name}, and never scrolls sideways`, async () => {
      await browser.viewport(sized(name));
      await browser.open(list, `document.querySelectorAll('.list-family').length === ${BIG.families}`);
      assert.ok((await browser.evaluate<number>("document.documentElement.scrollHeight")) <= most);
      assert.ok((await browser.evaluate<number>(SIDEWAYS)) <= 0);
      await browser.clickAt(".list-fold");
      await browser.until("document.querySelector('.list-row')", "the opened family");
      assert.ok((await browser.evaluate<number>(SIDEWAYS)) <= 0);
    });

  test("a refresh far down the page keeps what the person looks at in place", async () => {
    await browser.viewport(sized("phone-390"));
    await browser.open(list, `document.querySelectorAll('.list-family').length === ${BIG.families}`);
    const { proposals } = answer<{ proposals: Row[] }>(at, "asset", "proposals");
    const place = `Math.round(document.querySelector('${family("Family 30")}').getBoundingClientRect().top)`;
    await browser.evaluate(`document.querySelector('${family("Family 30")}').scrollIntoView({ block: "center" })`);
    const seenAt = await browser.evaluate<number>(place);
    answer(at, "asset", "dismiss", proposals[0]?.id ?? "", ...CHAT);
    await browser.until(
      `document.querySelector('${family("Family 0")} .list-count').textContent === "6"`,
      "the refresh",
    );
    assert.equal(await browser.evaluate(place), seenAt);
  });
});
