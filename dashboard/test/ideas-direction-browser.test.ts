import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { answer, fileOf, type Side } from "./command-support.ts";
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
const VERSIONS = `[...document.querySelectorAll(".direction-card h2")].map((h) => h.textContent)`;
const CORAL = `[...document.querySelectorAll("main .btn.approve")].map((b) => b.textContent.trim())`;
const WEARS_CORAL = `(() => {
  const probe = document.body.appendChild(document.createElement("i"));
  probe.style.color = "var(--coral)";
  const coral = getComputedStyle(probe).color;
  probe.remove();
  return getComputedStyle(document.querySelector("main .btn.approve")).backgroundColor === coral;
})()`;
const CHANGE = "Change the direction of project Orchard: warmer palette, no outlines";
const HOW_TO_CHANGE = `document.querySelector(".direction-how")?.textContent === ${JSON.stringify(`To change the direction, tell your agent, for example: ${CHANGE}`)}`;
const button = (action: string) => `main [data-action="direction-${action}"]`;

describe("the Direction tab", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let server: ChildProcess;
  let base: string;
  let at: Side;
  const world = makeWorld();
  const { store } = world;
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
    at = { world, config };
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

  const cardText = (version: number) =>
    browser.evaluate<string>(`document.querySelector('.direction-card[data-version="${version}"]').textContent`);

  test("with no leading idea the tab names the steps as the panel of an idea has them", async () => {
    const { id } = await addReference(store, {
      bytes: await flatPng("#803020"),
      title: "Oil lamp",
      state: "ready",
      by,
    });
    await confirm(RULES);
    await openTab("document.querySelector('.direction-card')");
    const said = await browser.evaluate<string>(
      "document.querySelector('[data-part=\"references\"] .muted').textContent",
    );
    assert.equal(said, "None. Open a ready picture on the board, press More and choose Lead the direction.");
    await browser.open(`${base}/p/orchard/ideas?idea=${id}`, "document.querySelector('.idea-more')");
    assert.equal(await browser.evaluate("document.querySelector('.idea-more').textContent"), "More");
    await browser.evaluate("document.querySelector('.idea-more').click()");
    await browser.until(
      `/Lead the direction/.test(document.querySelector('[data-action="idea-lead"]')?.textContent)`,
      "the control behind More",
    );
  });

  test("the top line of the board and the Direction tab count the same leading ideas", async () => {
    const topLine = "document.querySelector('main .place-lead:not(.idea-waiting)')?.textContent ?? ''";
    const leads = "[...document.querySelectorAll('.direction-leads li')].map((idea) => idea.textContent)";
    const both = async (version: number) => {
      await browser.open(`${base}/p/orchard/ideas`, `/direction v${version}/.test(${topLine})`);
      const said = await browser.evaluate<string>(topLine);
      await openTab(`document.querySelector('.direction-card[data-version="${version}"]')`);
      return { said, leads: await browser.evaluate<string[]>(leads) };
    };
    await addReference(store, { bytes: await flatPng("#803020"), title: "Oil lamp", state: "ready", by });
    await confirm(RULES);
    const without = await both(1);
    assert.deepEqual(without.leads, []);
    assert.match(without.said, /^1 ready idea\. No idea leads direction v1\./);
    await lead("Anvil", "#204060");
    await confirm(RULES);
    const withOne = await both(2);
    assert.deepEqual(withOne.leads, ["Anvil"]);
    assert.match(withOne.said, /^2 ready ideas\. 1 idea leads direction v2\./);
    assert.doesNotMatch(withOne.said, /changed since/);
    await lead("Horn", "#305030");
    const changed = await both(2);
    assert.deepEqual(changed.leads, ["Anvil"]);
    assert.match(changed.said, /^3 ready ideas\. 1 idea leads direction v2\. The ideas that lead changed since\./);
    await confirm(RULES);
    const withTwo = await both(3);
    assert.deepEqual(withTwo.leads, ["Anvil", "Horn"]);
    assert.match(withTwo.said, /^3 ready ideas\. 2 ideas lead direction v3\. 0 drafts/);
    await proposeDirection(store, RULES, by);
    await lead("Kettle", "#705030");
    await openTab(`document.querySelector('.direction-card[data-version="4"]')`);
    assert.doesNotMatch(await browser.evaluate<string>(topLine), /changed since/);
  });

  test("with no direction the tab says so and gives the commands, with a copy for the chat", async () => {
    await openTab("document.querySelector('.empty-state')");
    const shown = await browser.evaluate<string>("document.querySelector('.empty-state').textContent");
    assert.match(shown, /No direction yet/);
    assert.match(shown, /thurcast direction draft\s+thurcast direction propose FILE/);
    assert.match(await browser.evaluate<string>(TAB), /none/);
    assert.deepEqual(await browser.evaluate(CORAL), ["Copy for the chat"]);
    await browser.evaluate("navigator.clipboard.writeText = async (text) => { window.copied = text; }");
    await browser.until(HOW_TO_CHANGE, "how to change it, with the project's name");
    await browser.clickAt(button("ask"));
    await browser.until("window.copied", "the copy");
    assert.equal(await browser.evaluate("window.copied"), CHANGE);
  });

  test("a proposal is text to read, first, with the direction in force after it and what differs marked", async () => {
    await lead("Lagoon", "#19827d");
    await confirm(RULES);
    const palette = [
      { name: "teal", hex: "#19827d" },
      { name: "ember", hex: "#c82828" },
    ];
    await proposeDirection(store, { ...RULES, style: "Carved stone at dawn.", palette }, "agent painter");
    await openTab(`document.querySelector('${button("confirm")}')`);
    assert.deepEqual(await browser.evaluate(VERSIONS), ["Direction v2", "Direction v1"]);
    const proposed = await cardText(2);
    for (const words of [/proposed by agent painter/, /Carved stone at dawn/, /ember/, /#c82828/, /Round every corner/])
      assert.match(proposed, words);
    for (const words of [/In force/, /confirmed by you/, /Painted wood under a low sun/, /#19827d/, /Chrome/])
      assert.match(await cardText(1), words);
    assert.deepEqual(
      await browser.evaluate(
        `[...document.querySelectorAll(".direction-card:has(.is-changed)")].map((card) => [card.dataset.version, ...[...card.querySelectorAll(".direction-part:has(.is-changed)")].map((part) => part.dataset.part)])`,
      ),
      [["2", "style", "palette"]],
    );
    assert.equal(
      await browser.evaluate(`getComputedStyle(document.querySelector(".direction-palette code")).userSelect`),
      "all",
    );
  });

  test("nothing on the tab can be typed in, and only the person's decisions and the copies are buttons", async () => {
    await lead("Lagoon", "#19827d");
    await confirm(RULES);
    await proposeDirection(store, RULES, "agent painter");
    await openTab(`document.querySelector('${button("confirm")}')`);
    assert.equal(await browser.evaluate("document.querySelectorAll('main :is(input, textarea, select)').length"), 0);
    assert.deepEqual(
      await browser.evaluate(
        `[...document.querySelectorAll("main .direction button")].map((b) => b.textContent.trim())`,
      ),
      ["Confirm direction v2", "Dismiss", "Copy for the chat", "Copy for the chat"],
    );
    assert.deepEqual(await browser.evaluate(CORAL), ["Confirm direction v2"]);
    await browser.evaluate("navigator.clipboard.writeText = async (text) => { window.copied = text; }");
    await browser.clickAt(`.direction-card[data-version="2"] [data-action="direction-copy"]`);
    await browser.until("window.copied", "the copy");
    assert.equal(await browser.evaluate("window.copied"), "Direction 2 in project Orchard: ");
  });

  test("the direction in force says how to change it, with a sentence to copy", async () => {
    await lead("Lagoon", "#19827d");
    await confirm(RULES);
    await openTab(HOW_TO_CHANGE);
    await browser.evaluate("navigator.clipboard.writeText = async (text) => { window.copied = text; }");
    await browser.clickAt(`.direction-card[data-version="1"] ${button("ask").replace("main ", "")}`);
    await browser.until("window.copied", "the copy");
    assert.equal(await browser.evaluate("window.copied"), CHANGE);
    await browser.until("/put your own change in place of the example/.test(document.body.textContent)", "the hint");
  });

  test("a project name that is read late replaces the project's id in the sentence", async () => {
    await lead("Lagoon", "#19827d");
    await confirm(RULES);
    const { identifier } = await browser.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        window.EventSource = class extends EventTarget { close() {} };
        const ask = window.fetch;
        window.fetch = (...asked) =>
          String(asked[0]).endsWith("/api/projects") && !window.namesAnswer
            ? Promise.resolve(Response.json({ error: "busy" }, { status: 503 }))
            : ask(...asked);
      })()`,
    });
    try {
      const says = (name: string) =>
        `document.querySelector(".direction-how")?.textContent.includes("of project ${name}:")`;
      await openTab(says("orchard"));
      await new Promise((settled) => setTimeout(settled, 1000));
      assert.equal(await browser.evaluate(says("orchard")), true);
      await browser.evaluate("window.namesAnswer = true");
      await browser.until(says("Orchard"), "the name", 15_000);
    } finally {
      await browser.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    }
  });

  test("direction propose sets every part, and the page shows it within the refresh", async () => {
    await lead("Lagoon", "#19827d");
    await confirm(RULES);
    await openTab(`document.querySelector('.direction-card[data-version="1"]')`);
    const rules = {
      style: "Carved stone at dawn.",
      palette: [{ name: "slate", hex: "#405060" }],
      do: ["Chip every edge", "Keep it heavy"],
      dont: ["Neon"],
    };
    answer(at, "direction", "propose", fileOf("rules.json", rules));
    await browser.until(`document.querySelector('.direction-card[data-version="2"]')`, "the proposal", 15_000);
    const shown = await cardText(2);
    for (const words of [rules.style, "slate", "#405060", ...rules.do, ...rules.dont, "Lagoon"])
      assert.ok(shown.includes(words), words);
    assert.deepEqual(waiting(readDirections(store))?.rules, rules);
  });

  test("a waiting direction is marked in the menu and is confirmed only after a dialog", async () => {
    await lead("Lagoon", "#19827d");
    await proposeDirection(store, RULES, "agent painter");
    await openTab(`document.querySelector('${button("confirm")}')`);
    await browser.until(`/waits for you/.test(${TAB}) && ${DOT}`, "the marks on the tab and the menu", 15_000);
    assert.match(await browser.evaluate<string>(MAIN), /project's own style text/);
    await browser.clickAt(button("confirm"));
    await browser.until("document.querySelector('dialog[open]')", "the dialog");
    assert.equal(confirmed(), undefined, "nothing is confirmed before the dialog is answered");
    await browser.confirm("the direction");
    await eventually(() => confirmed()?.version === 1, "the confirmed version");
    await browser.until(`/v1/.test(${TAB}) && !${DOT}`, "the version on the tab and no mark left", 15_000);
    await browser.clickAt('.idea-tabs a[href$="/ideas"]');
    await browser.until(`/leads? direction v1/.test(${MAIN})`, "the direction named on the board");
  });

  test("a dismissed direction stays in the history, and the one in force stays", async () => {
    await lead("Lagoon", "#19827d");
    await confirm(RULES);
    await proposeDirection(store, { ...RULES, style: "Neon." }, "agent painter");
    await openTab(`document.querySelector('${button("dismiss")}')`);
    await browser.clickAt(button("dismiss"));
    await eventually(() => readDirections(store).at(-1)?.state === "dismissed", "the dismissal");
    await browser.until(`!document.querySelector('${button("dismiss")}')`, "the proposal to go");
    assert.deepEqual(await browser.evaluate(VERSIONS), ["Direction v1"]);
    assert.match(
      await browser.evaluate<string>("document.querySelector('.direction-history').textContent"),
      /v2dismissed.*v1in force/,
    );
    assert.equal(confirmed()?.version, 1);
  });

  test("a proposal whose leading ideas changed can only be dismissed, and the page says why", async () => {
    const { id } = await lead("Lagoon", "#19827d");
    await proposeDirection(store, RULES, "agent painter");
    await editReference(store, id, { pinned: false });
    await openTab(`/ideas that lead changed/.test(${MAIN})`);
    assert.equal(await browser.evaluate(`document.querySelector('${button("confirm")}').disabled`), true);
    assert.equal(await browser.evaluate(`document.querySelector('${button("dismiss")}').disabled`), false);
    assert.equal(await browser.evaluate(WEARS_CORAL), true, "an action that cannot run stays coral");
  });

  test("a direction in force whose leading ideas changed says so, and a proposal marks its new ones", async () => {
    await lead("Lagoon", "#19827d");
    await confirm(RULES);
    await lead("Ember", "#c82828");
    await openTab(`/changed since this was confirmed/.test(${MAIN})`);
    const { palette, ...others } = RULES;
    const colours = palette.map(({ name, hex }) => ({ hex, name }));
    await proposeDirection(store, { ...others, palette: colours }, "agent painter");
    await openTab(`document.querySelector('${button("confirm")}')`);
    assert.doesNotMatch(await browser.evaluate<string>(MAIN), /changed since/);
    assert.deepEqual(
      await browser.evaluate(
        `[...document.querySelectorAll(".direction-part:has(.is-changed)")].map((part) => part.dataset.part)`,
      ),
      ["references"],
    );
  });

  test("with only dismissed versions the tab says there is none, and keeps them in the history", async () => {
    await lead("Lagoon", "#19827d");
    const { version } = await proposeDirection(store, RULES, "agent painter");
    await decideDirection(store, version, "dismissed", by);
    await openTab("document.querySelector('.empty-state')");
    assert.match(
      await browser.evaluate<string>("document.querySelector('.direction-history').textContent"),
      /v1dismissed/,
    );
  });

  test("a dashboard that takes no changes shows the proposal, with both decisions off and the reason", async () => {
    await lead("Lagoon", "#19827d");
    await proposeDirection(store, RULES, "agent painter");
    const config = fileOf("dashboard.json", { projects: [{ id: "orchard", name: "Orchard", store }] });
    const closed = await startDashboard(["--config", config]);
    try {
      await browser.open(
        `${closed.base}/p/orchard/ideas?tab=direction`,
        `document.querySelector('${button("confirm")}')`,
      );
      assert.deepEqual(
        await browser.evaluate(`[...document.querySelectorAll(".direction-acts button")].map((b) => b.disabled)`),
        [true, true],
      );
      assert.equal(await browser.evaluate(WEARS_CORAL), true);
      assert.match(
        await browser.evaluate<string>("document.querySelector('.action-reason').textContent"),
        /fleet\.access/,
      );
    } finally {
      closed.server.kill();
    }
  });

  test("leading ideas that change while the dialog is open refuse the confirmation, with the reason", async () => {
    const { id } = await lead("Lagoon", "#19827d");
    await proposeDirection(store, RULES, "agent painter");
    await openTab(`document.querySelector('${button("confirm")}')`);
    await browser.clickAt(button("confirm"));
    await browser.until("document.querySelector('dialog[open]')", "the dialog");
    await editReference(store, id, { pinned: false });
    await browser.confirm("the direction");
    await browser.until(
      `/propose it again/.test(document.querySelector('main [role="alert"]')?.textContent)`,
      "the reason",
    );
    assert.equal(confirmed(), undefined);
    assert.notEqual(await browser.evaluate("document.activeElement.tagName"), "BODY");
    const kept = readFileSync(join(store, DIRECTION_FILE));
    writeFileSync(join(store, DIRECTION_FILE), "{");
    await browser.until(`/could not be read/.test(${MAIN})`, "the unreadable file", 15_000);
    writeFileSync(join(store, DIRECTION_FILE), kept);
    await browser.until("document.querySelector('.direction-card')", "the same direction", 15_000);
    assert.match(
      await browser.evaluate<string>(`document.querySelector('main [role="alert"]')?.textContent ?? ""`),
      /propose it again/,
      "the reason stays while the direction is the same",
    );
    await proposeDirection(store, RULES, "agent painter");
    await browser.until(`document.querySelector('.direction-card[data-version="2"]')`, "the new proposal", 15_000);
    assert.equal(await browser.evaluate(`document.querySelector('main [role="alert"]')`), null, "the reason is gone");
  });

  test("Settings shows the direction in force and links to it", async () => {
    await lead("Lagoon", "#19827d");
    await confirm(RULES);
    await browser.open(`${base}/p/orchard/settings/style`, `/Painted wood under a low sun/.test(${MAIN})`);
    await browser.evaluate(`document.querySelector('main a[href$="/ideas?tab=direction"]').click()`);
    await browser.until(`/v1/.test(${TAB})`, "the Direction tab");
  });

  test("Dismiss decides the version on the page, never one that came since", async () => {
    await lead("Lagoon", "#19827d");
    await proposeDirection(store, RULES, "agent painter");
    await openTab(`document.querySelector('${button("dismiss")}')`);
    assert.equal(await browser.evaluate(`document.querySelector('${button("dismiss")}').dataset.value`), "1");
    await proposeDirection(store, { ...RULES, style: "Neon." }, "agent painter");
    await browser.clickAt(button("dismiss"));
    await browser.until(
      `document.querySelector('main [role="alert"]') || document.querySelector('.direction-card[data-version="2"]')`,
      "the answer",
    );
    assert.equal(waiting(readDirections(store))?.version, 2);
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
