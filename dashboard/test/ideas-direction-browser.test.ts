import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import {
  DIRECTION_FILE,
  decideDirection,
  inForce,
  proposeDirection,
  readDirections,
  waiting,
} from "../../core/src/references/direction.ts";
import { addReference, editReference, readLibrary, removeReference } from "../../core/src/references/library.ts";
import type { Reference } from "../../core/src/schema/references.ts";
import { flatPng } from "../../core/test/references/pictures.ts";
import { makeWorld, tempDir } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const sized = (name: string) => VIEWPORTS.find((v) => v.name === name) as Viewport;
const SECRET = "s3cret-for-directions";
const RULES = {
  style: "Painted wood under a low sun.",
  palette: [{ name: "teal", hex: "#19827d" }],
  do: ["Round every corner"],
  dont: ["Chrome"],
};
const MAIN = "document.querySelector('main').textContent";
const TAB = `document.querySelector('.idea-tabs a[aria-current="page"]')?.textContent`;
const DOT = `document.querySelector('.side-nav a[data-entry="Ideas"] .waits-dot')`;
const CORAL = `[...document.querySelectorAll("main .btn.approve")].map((b) => b.textContent.trim())`;
const button = (action: string) => `main [data-action="direction-${action}"]`;

describe("the Direction tab", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let server: ChildProcess;
  let base: string;
  const store = makeWorld().store;
  const by = "owner";
  const confirmed = () => inForce(readDirections(store));
  const eventually = async (condition: () => boolean, what: string) => {
    for (const end = Date.now() + 5000; !condition(); ) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  const openTab = (ready: string) => browser.open(`${base}/p/orchard/ideas?tab=direction`, ready);
  const lead = async (title: string, hex: string) =>
    addReference(store, { bytes: await flatPng(hex), title, state: "ready", pinned: true, takes: ["palette"], by });
  const confirm = async (rules: object) => {
    const { version } = await proposeDirection(store, rules, by);
    await decideDirection(store, version, "confirmed", by);
  };
  const retype = async (field: string, text: string) => {
    await browser.clickAt(field);
    await browser.evaluate(`document.querySelector(${JSON.stringify(field)}).select()`);
    await browser.type(text);
  };

  before(async () => {
    const root = tempDir("ideas-direction");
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
    rmSync(join(store, DIRECTION_FILE), { force: true });
    await browser.viewport(sized("desktop"));
  });

  test("with nothing ready a direction cannot be drafted, and the page says why", async () => {
    await addReference(store, { title: "Boats", note: "Small boats", by });
    await openTab(`document.querySelector('${button("draft")}')`);
    assert.equal(await browser.evaluate(`document.querySelector('${button("draft")}').disabled`), true);
    assert.match(await browser.evaluate<string>(MAIN), /Mark at least one idea ready/);
    const gap = await browser.evaluate<number>(
      `document.querySelector(".empty-state a").getBoundingClientRect().top - document.querySelector(".action-reason").getBoundingClientRect().top`,
    );
    assert.ok(gap > 0 && gap < 90, `the way to the board is right under the reason, not ${gap} px below`);
    assert.deepEqual(await browser.evaluate(CORAL), ["Draft a direction"]);
    assert.match(await browser.evaluate<string>(TAB), /none/);
  });

  test("a direction is drafted from the ideas that lead, waits for a person, and is confirmed after a dialog", async () => {
    await lead("Lagoon", "#19827d");
    await openTab(`document.querySelector('${button("draft")}')`);
    await browser.clickAt(button("draft"));
    await eventually(() => waiting(readDirections(store)) !== undefined, "the proposal");
    const proposed = waiting(readDirections(store));
    assert.equal(proposed?.rules.palette.length, 1);
    assert.equal(proposed?.references.length, 1);
    await browser.until(`/waits for you/.test(${TAB}) && ${DOT}`, "the marks on the tab and the menu", 15_000);
    assert.equal((await browser.evaluate<string[]>(CORAL)).length, 1);

    await browser.clickAt(button("confirm"));
    await browser.until("document.querySelector('dialog[open]')", "the dialog");
    assert.equal(confirmed(), undefined, "nothing is confirmed before the dialog is answered");
    await browser.confirm("the direction");
    await eventually(() => confirmed()?.version === 1, "the confirmed version");
    await browser.until(`/v1/.test(${TAB}) && !${DOT}`, "the version on the tab and no mark left", 15_000);
    await browser.clickAt('.idea-tabs a[href$="/ideas"]');
    await browser.until(`/feeds? direction v1/.test(${MAIN})`, "the direction named on the board");
  });

  test("a proposal is edited, then confirmed as edited; a text too long keeps what was typed", async () => {
    await lead("Lagoon", "#19827d");
    await proposeDirection(store, RULES, "agent painter");
    await openTab(`document.querySelector('${button("edit")}')`);
    await browser.clickAt(button("edit"));
    await retype("#direction-style", "word ".repeat(118).trim());
    await retype("#direction-do", `${"Keep it very round and soft ".repeat(6).trim()}\n`.repeat(3).trim());
    await browser.clickAt(button("confirm"));
    await browser.confirm("the long direction");
    await browser.until(`/too long/.test(document.querySelector('main [role="alert"]')?.textContent)`, "the reason");
    assert.match(await browser.evaluate<string>("document.querySelector('#direction-style').value"), /^word word/);
    assert.equal(confirmed(), undefined);

    await retype("#direction-style", "Carved stone at dawn.");
    await retype("#direction-do", "Chip every edge\n\nKeep it heavy");
    await browser.clickAt(button("confirm"));
    await browser.confirm("the edited direction");
    await eventually(() => confirmed() !== undefined, "the confirmed version");
    assert.deepEqual(confirmed()?.rules, {
      ...RULES,
      style: "Carved stone at dawn.",
      do: ["Chip every edge", "Keep it heavy"],
    });
  });

  test("only the parts that differ from the direction in force are marked", async () => {
    await lead("Lagoon", "#19827d");
    await confirm(RULES);
    await proposeDirection(store, { ...RULES, style: "Carved stone at dawn." }, "agent painter");
    await openTab(`document.querySelector('${button("confirm")}')`);
    assert.deepEqual(
      await browser.evaluate(
        `[...document.querySelectorAll(".direction-part:has(.is-changed)")].map((p) => p.dataset.part)`,
      ),
      ["style"],
    );
    assert.match(await browser.evaluate<string>("document.querySelector('.is-changed').textContent"), /v1/);
  });

  test("a dismissed direction stays in the history and can be proposed again", async () => {
    await lead("Lagoon", "#19827d");
    await confirm(RULES);
    await confirm({ ...RULES, style: "Carved stone at dawn." });
    await proposeDirection(store, { ...RULES, style: "Neon." }, "agent painter");
    await openTab(`document.querySelector('${button("dismiss")}')`);
    await browser.clickAt(button("dismiss"));
    await eventually(() => readDirections(store).at(-1)?.state === "dismissed", "the dismissal");
    await browser.until(`!document.querySelector('${button("dismiss")}')`, "the proposal to go");
    assert.equal(await browser.evaluate("document.querySelectorAll('.direction-history li').length"), 3);
    assert.equal(confirmed()?.version, 2);

    await browser.clickAt(`${button("again")}[data-value="1"]`);
    await eventually(() => waiting(readDirections(store))?.version === 4, "the new proposal");
    assert.deepEqual(waiting(readDirections(store))?.rules, RULES);
    assert.equal(confirmed()?.version, 2, "proposing again puts nothing in force");
  });

  test("a proposal whose leading ideas changed cannot be confirmed, only drafted again", async () => {
    const { id } = await lead("Lagoon", "#19827d");
    await lead("Ember", "#c82828");
    await proposeDirection(store, RULES, "agent painter");
    await editReference(store, id, { pinned: false });
    await openTab(`/ideas that lead changed/.test(${MAIN})`);
    assert.equal(await browser.evaluate(`document.querySelector('${button("confirm")}')`), null);
    assert.equal(await browser.evaluate(`document.querySelector('${button("edit")}')`), null);
    assert.deepEqual(await browser.evaluate(CORAL), ["Draft a new direction"]);
    await browser.clickAt(button("draft"));
    await eventually(() => waiting(readDirections(store))?.version === 2, "the new draft");
    await browser.until(`document.querySelector('${button("confirm")}')`, "a draft that can be confirmed");
  });

  test("changing a direction starts from the one in force, with its colours and rules", async () => {
    await lead("Ember", "#c82828");
    await confirm(RULES);
    await openTab(`document.querySelector('${button("change")}')`);
    await browser.clickAt(button("change"));
    await eventually(() => waiting(readDirections(store)) !== undefined, "the proposal");
    assert.deepEqual(waiting(readDirections(store))?.rules, RULES);
    await browser.until("document.querySelector('#direction-style')", "the fields to edit it");
  });

  const asksBeforeLeaving = () =>
    browser.evaluate<boolean>(`!window.dispatchEvent(new Event("beforeunload", { cancelable: true }))`);

  test("leaving a direction being changed asks only once something is typed", async () => {
    await lead("Ember", "#c82828");
    await confirm(RULES);
    await openTab(`document.querySelector('${button("change")}')`);
    await browser.evaluate(`(() => {
      const send = window.fetch;
      const held = new Promise((done) => { window.answer = done; });
      let isProposed = false;
      window.fetch = async (...asked) => {
        const path = String(asked[0]);
        if (path.endsWith("/api/direction")) {
          window.readsAgain = isProposed;
          await held;
        }
        const answer = await send(...asked);
        if (path.endsWith("/api/direction/propose")) isProposed = true;
        return answer;
      };
    })()`);
    await browser.clickAt(button("change"));
    await browser.until("window.readsAgain", "the versions to be read again");
    assert.equal(await asksBeforeLeaving(), false, "nothing is typed");
    await browser.evaluate("window.answer()");
    await browser.until("document.querySelector('#direction-style')", "the fields");
    assert.equal(await asksBeforeLeaving(), false, "still nothing is typed");
    await retype("#direction-style", "My own words.");
    assert.equal(await asksBeforeLeaving(), true, "something is typed");
    await browser.clickAt(button("edit-stop"));
    await browser.confirm("dropping them");
    await browser.until("!document.querySelector('#direction-style')", "the fields to go");
    assert.equal(await asksBeforeLeaving(), false, "the text is dropped");
  });

  test("a proposal with loose spaces and lines is not taken for typed text", async () => {
    await lead("Lagoon", "#19827d");
    const { style, ...others } = RULES;
    await proposeDirection(store, { ...others, style: `${style}\n` }, "agent painter");
    await openTab(`document.querySelector('${button("edit")}')`);
    await browser.clickAt(button("edit"));
    await browser.until("document.querySelector('#direction-style')", "the fields");
    assert.equal(await asksBeforeLeaving(), false);
  });

  test("a proposal that arrives while one is edited never takes the typed text", async () => {
    await lead("Lagoon", "#19827d");
    await proposeDirection(store, RULES, "agent painter");
    await openTab(`document.querySelector('${button("edit")}')`);
    await browser.clickAt(button("edit"));
    await retype("#direction-style", "My own words.");
    await proposeDirection(store, { ...RULES, style: "Neon." }, "agent painter");
    await browser.until(`/v2 was proposed/.test(${MAIN})`, "the notice", 15_000);
    assert.equal(await browser.evaluate("document.querySelector('#direction-style').value"), "My own words.");
    await browser.clickAt(button("confirm"));
    await browser.confirm("my words");
    await eventually(() => confirmed()?.rules.style === "My own words.", "my words in force");
  });

  test("Settings shows the direction in force and links to it", async () => {
    await lead("Lagoon", "#19827d");
    await confirm(RULES);
    await browser.open(`${base}/p/orchard/settings/style`, `/Painted wood under a low sun/.test(${MAIN})`);
    await browser.evaluate(`document.querySelector('main a[href$="/ideas?tab=direction"]').click()`);
    await browser.until(`/v1/.test(${TAB})`, "the Direction tab");
  });

  test("a new draft over a direction in force marks what it changes before it is edited", async () => {
    await confirm(RULES);
    await lead("Ember", "#c82828");
    await openTab(`document.querySelector('${button("draft")}')`);
    await browser.clickAt(button("draft"));
    await browser.until("document.querySelector('[data-part=palette] .is-changed')", "the mark on the palette");
    assert.equal(await browser.evaluate("document.querySelector('#direction-style')"), null);
  });

  test("Dismiss decides the version on the page, never one that came since", async () => {
    await lead("Lagoon", "#19827d");
    await proposeDirection(store, RULES, "agent painter");
    await openTab(`document.querySelector('${button("dismiss")}')`);
    assert.equal(await browser.evaluate(`document.querySelector('${button("dismiss")}').dataset.value`), "1");
    await proposeDirection(store, { ...RULES, style: "Neon." }, "agent painter");
    await browser.clickAt(button("dismiss"));
    await browser.until(`document.querySelector('main [role="alert"]') || /Direction v2/.test(${MAIN})`, "the answer");
    assert.equal(waiting(readDirections(store))?.version, 2);
  });

  test("my changes are not put in force with other leading ideas than the ones shown", async () => {
    await lead("Lagoon", "#19827d");
    const { id } = await lead("Ember", "#c82828");
    await proposeDirection(store, RULES, "agent painter");
    await openTab(`document.querySelector('${button("edit")}')`);
    await browser.clickAt(button("edit"));
    await retype("#direction-style", "My own words.");
    await browser.clickAt(button("confirm"));
    await browser.until("document.querySelector('dialog[open]')", "the dialog");
    await editReference(store, id, { pinned: false });
    await browser.confirm("my words");
    await browser.until(
      `/lead changed/.test(document.querySelector('main [role="alert"]')?.textContent)`,
      "the reason",
    );
    assert.equal(confirmed(), undefined);
    assert.equal(waiting(readDirections(store))?.rules.style, "My own words.", "the text is kept as a proposal");
    assert.notEqual(await browser.evaluate("document.activeElement.tagName"), "BODY");
  });

  test("typed changes are dropped only after a question", async () => {
    await lead("Lagoon", "#19827d");
    await proposeDirection(store, RULES, "agent painter");
    await openTab(`document.querySelector('${button("edit")}')`);
    await browser.clickAt(button("edit"));
    await retype("#direction-style", "My own words.");
    await browser.clickAt(button("edit-stop"));
    await browser.until("document.querySelector('dialog[open]')", "the question");
    await browser.key("Escape");
    await browser.until("!document.querySelector('dialog[open]')", "the dialog to close");
    assert.equal(await browser.evaluate("document.querySelector('#direction-style').value"), "My own words.");
    await browser.clickAt(button("edit-stop"));
    await browser.confirm("dropping them");
    await browser.until("!document.querySelector('#direction-style')", "the fields to go");
  });

  test("fields nobody typed in close without a question, even after a newer proposal", async () => {
    await lead("Lagoon", "#19827d");
    await proposeDirection(store, RULES, "agent painter");
    await openTab(`document.querySelector('${button("edit")}')`);
    await browser.clickAt(button("edit"));
    await proposeDirection(store, { ...RULES, style: "Neon." }, "agent painter");
    await browser.until(`/v2 was proposed/.test(${MAIN})`, "the notice", 15_000);
    await browser.clickAt(button("edit-stop"));
    await browser.until(`!document.querySelector('#direction-style') && /Neon/.test(${MAIN})`, "the newer proposal");
  });

  test("a direction in force can still be changed when no idea is ready any more", async () => {
    const { id } = await lead("Lagoon", "#19827d");
    await confirm(RULES);
    await removeReference(store, id);
    await openTab(`document.querySelector('${button("change")}')`);
    assert.equal(await browser.evaluate(`document.querySelector('${button("change")}').disabled`), false);
  });

  test("Settings says when the direction cannot be read", async () => {
    writeFileSync(join(store, DIRECTION_FILE), "{");
    await browser.open(`${base}/p/orchard/settings/style`, `/could not be read/.test(${MAIN})`);
    assert.doesNotMatch(await browser.evaluate<string>(MAIN), /None confirmed/);
  });

  test("a phone shows the tab with no sideways scroll, and a leading idea opens from it", async () => {
    const idea: Reference = await lead("Lagoon", "#19827d");
    await proposeDirection(store, { ...RULES, style: "wordwithoutanyspace".repeat(20) }, "agent painter");
    for (const name of ["phone-390", "phone-360", "desktop"]) {
      await browser.viewport(sized(name));
      await openTab(`document.querySelector('${button("confirm")}')`);
      assert.ok(await browser.evaluate("document.documentElement.scrollWidth <= innerWidth"), name);
    }
    await browser.clickAt(`.direction-leads a[href*="${idea.id}"]`);
    await browser.until("document.querySelector('.idea-panel')", "the idea");
    await browser.evaluate("history.back()");
    await browser.until(`document.querySelector('${button("confirm")}')`, "the direction after Back");
  });
});
