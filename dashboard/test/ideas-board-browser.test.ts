import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { addReference } from "../../core/src/references/library.ts";
import { animatedGif, flatPng } from "../../core/test/references/pictures.ts";
import { makeWorld, tempDir } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const sized = (name: string) => VIEWPORTS.find((v) => v.name === name) as Viewport;
const DESKTOP = sized("desktop");
const PHONE = sized("phone-390");
const SECRET = "s3cret-for-the-board";
const PLACES = ["Ideas", "Pipeline", "Review", "Assets", "Agents", "Activity", "Settings"];
const PDF = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n");

const CORAL = `(() => {
  const visible = (e) => { const r = e.getBoundingClientRect(); return r.width > 1 && r.height > 1 && getComputedStyle(e).visibility !== "hidden" && !e.closest("details:not([open]) > :not(summary)"); };
  const probe = document.createElement("i");
  probe.style.color = "var(--coral)";
  document.body.append(probe);
  const tone = getComputedStyle(probe).color;
  probe.remove();
  return [...document.querySelectorAll("body *")].filter(visible).filter((e) => getComputedStyle(e).backgroundColor === tone).map((e) => e.textContent.trim());
})()`;
const CARDS = `[...document.querySelectorAll(".idea-card")].map((c) => c.querySelector(".idea-title").textContent.trim())`;
const DIALOG = "document.querySelector('dialog[open] input[name=secret]')";
const card = (title: string) =>
  `[...document.querySelectorAll(".idea-card")].find((c) => c.textContent.includes(${JSON.stringify(title)}))`;

type Dropped = { name: string; type: string; bytes: Buffer };
const transfer = (kind: "drop" | "paste", files: Dropped[]) => `(() => {
  const data = new DataTransfer();
  for (const [name, type, bytes] of ${JSON.stringify(files.map((f) => [f.name, f.type, f.bytes.toString("base64")]))})
    data.items.add(new File([Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0))], name, { type }));
  const event = ${kind === "drop" ? `new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true })` : `new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true })`};
  document.querySelector("#main").dispatchEvent(event);
  return event.defaultPrevented;
})()`;

describe("the Ideas board: see what a project collects and add to it", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let server: ChildProcess;
  let base: string;
  let closed: { server: ChildProcess; base: string };
  const page = (project: string) => `${base}/p/${project}/ideas`;
  const BOARD = "document.querySelector('.idea-card')";
  const EMPTY = "document.querySelector('#main .empty-state')";
  const keepSecret = (value: string | undefined) =>
    browser.evaluate(
      value === undefined
        ? "localStorage.clear()"
        : `localStorage.setItem("thurcast-fleet-secret", ${JSON.stringify(value)})`,
    );
  const png = async (name: string, colour: string): Promise<Dropped> => ({
    name,
    type: "image/png",
    bytes: await flatPng(colour),
  });

  before(async () => {
    const root = tempDir("ideas-board");
    const few = makeWorld().store;
    const many = makeWorld().store;
    const by = "owner";
    const broken = makeWorld().store;
    mkdirSync(join(broken, "_pipeline"), { recursive: true });
    writeFileSync(join(broken, "_pipeline", "references.json"), "{}");
    const ready = { state: "ready", note: "the worn edges", by } as const;
    await addReference(few, { ...ready, bytes: await flatPng("#aa5500"), title: "Crate stack", group: "Dock props" });
    await addReference(few, {
      bytes: await animatedGif(["#aa0000", "#00aa00", "#0000aa"]),
      title: "Lantern loop",
      group: "Lighthouse",
      by: "art-scout",
    });
    await addReference(few, { title: "Small boats only", note: "Small boats only, nothing with an engine.", by });
    for (let n = 0; n < 15; n++)
      await addReference(many, { title: `Idea ${n}`, note: `Idea number ${n}`, group: "Signs", by });
    writeFileSync(join(root, "secret"), `${SECRET}\n`);
    const config = join(root, "dashboard.json");
    writeFileSync(
      config,
      JSON.stringify({
        projects: [
          { id: "orchard", name: "Orchard", store: few },
          { id: "harbor", name: "Harbor", store: many },
          { id: "meadow", name: "Meadow", store: makeWorld().store },
          { id: "quarry", name: "Quarry", store: makeWorld().store },
          { id: "broken", name: "Broken", store: broken },
          { id: "valley", name: "Valley", store: makeWorld().store },
        ],
        fleet: { command: ["true"], access: { secret_file: join(root, "secret") }, orchestration: true },
      }),
    );
    ({ server, base } = await startDashboard(["--config", config]));
    const noAccess = join(root, "no-access.json");
    writeFileSync(noAccess, JSON.stringify({ projects: [{ id: "orchard", name: "Orchard", store: few }] }));
    closed = await startDashboard(["--config", noAccess]);
    browser = await Browser.launch(chromium as string);
  });

  after(async () => {
    await browser?.close();
    server?.kill();
    closed?.server.kill();
  });

  beforeEach(async () => {
    await browser.viewport(DESKTOP);
    await browser.open(page("orchard"), BOARD);
    await keepSecret(SECRET);
  });

  for (const viewport of [DESKTOP, PHONE]) {
    test(`the board draws its groups and the menu its seven places at ${viewport.name}`, async () => {
      await browser.viewport(viewport);
      await browser.open(page("orchard"), BOARD);
      const drawn = await browser.evaluate<Record<string, unknown>>(`({
        title: document.querySelector("main h1").textContent.trim(),
        places: [...document.querySelectorAll("#side .side-nav a")].map((a) => a.dataset.entry),
        here: document.querySelector('#side [aria-current="page"]').dataset.entry,
        sideways: document.documentElement.scrollWidth > innerWidth,
        groups: [...document.querySelectorAll(".idea-group h2")].map((h) => h.textContent.trim()),
        ready: [...document.querySelectorAll(".idea-group .idea-count")].map((c) => c.textContent.trim()),
        states: [...document.querySelectorAll(".idea-card [data-state]")].map((c) => c.textContent.trim()),
        agents: [...document.querySelectorAll(".idea-card")].filter((c) => c.querySelector(".idea-agent")).length,
      })`);
      assert.deepEqual(drawn, {
        title: "Ideas",
        places: PLACES,
        here: "Ideas",
        sideways: false,
        groups: ["Not grouped", "Dock props", "Lighthouse"],
        ready: ["0 of 1 ready", "1 of 1 ready", "0 of 1 ready"],
        states: ["Draft", "Ready", "Draft"],
        agents: 1,
      });
      assert.deepEqual(await browser.evaluate(CORAL), ["Add ideas"]);
    });

    test(`an empty project shows one sentence and one coral button at ${viewport.name}`, async () => {
      await browser.viewport(viewport);
      await browser.open(page("meadow"), EMPTY);
      const text = await browser.evaluate<string[]>(
        `[...document.querySelectorAll("#main .empty-state p")].map((p) => p.textContent.trim())`,
      );
      assert.equal(text.length, 1, text.join(" | "));
      assert.match(text[0] as string, /^[^.!?]+[.!?]$/);
      assert.deepEqual(await browser.evaluate(CORAL), ["Add ideas"]);
      assert.ok(await browser.evaluate("document.documentElement.scrollWidth <= innerWidth"));
    });
  }

  test("a dropped picture becomes a draft card with no reload, and a file that is no picture is refused on its row", async () => {
    await browser.open(page("quarry"), EMPTY);
    await browser.evaluate("window.sameVisit = true");
    const files = [
      await png("pier.png", "#224466"),
      { name: "moodboard.png", type: "image/png", bytes: PDF },
      await png("gull.png", "#ddeeff"),
    ];
    assert.equal(await browser.evaluate(transfer("drop", files)), true);
    await browser.until("document.querySelector('[data-action=\"ideas-tray-done\"]')", "the upload to end");
    assert.deepEqual(await browser.evaluate(CARDS), ["gull", "pier"]);
    const tray = await browser.evaluate<string[]>(
      `[document.querySelector(".idea-tray b").textContent, ...[...document.querySelectorAll(".idea-upload")].map((r) => r.textContent)]`,
    );
    assert.equal(tray[0], "2 added as drafts, 1 refused");
    assert.equal(tray.length, 2, tray.join(" | "));
    assert.match(tray[1] as string, /moodboard\.png.*(PNG|image)/s);
    assert.deepEqual(await browser.evaluate(CORAL), ["Add ideas"]);
    assert.equal(await browser.evaluate("window.sameVisit"), true);

    await browser.evaluate(transfer("drop", [files[0] as Dropped]));
    await browser.until("document.querySelector('.idea-tray').textContent.includes('already')", "the duplicate's row");
    assert.equal((await browser.evaluate<string[]>(CARDS)).length, 2);
    await browser.evaluate(`document.querySelector('[data-action="ideas-tray-done"]').click()`);
    assert.ok(await browser.evaluate("!document.querySelector('.idea-tray')"));
  });

  test("a pasted picture and a chosen file are added as well", async () => {
    await browser.evaluate(transfer("paste", [await png("pasted.png", "#123456")]));
    await browser.until(card("pasted"), "the pasted picture");
    const chosen = join(tempDir("ideas-chosen"), "chosen.png");
    writeFileSync(chosen, await flatPng("#654321"));
    const { root } = (await browser.send("DOM.getDocument")) as { root: { nodeId: number } };
    const { nodeId } = await browser.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#idea-files" });
    await browser.send("DOM.setFileInputFiles", { files: [chosen], nodeId });
    await browser.until(card("chosen"), "the chosen file");
  });

  test("what is typed while a sentence is being saved stays in the field", async () => {
    await browser.evaluate(`(() => {
      const answered = window.fetch;
      window.fetch = async (...asked) => {
        if (asked[1]?.method === "POST") await new Promise((go) => { window.letItThrough = go; });
        return answered(...asked);
      };
      document.querySelector("#idea-text").focus();
    })()`);
    await browser.type("The first idea");
    await browser.key("Enter");
    await browser.until("window.letItThrough", "the save to be on its way");
    await browser.type("the second one");
    await browser.evaluate("window.letItThrough()");
    await browser.until(card("The first idea"), "the first idea");
    assert.equal(await browser.evaluate("document.querySelector('#idea-text').value"), "the second one");
  });

  test("a file name cut in the middle of an emoji is added, and the files after it as well", async () => {
    await browser.evaluate(
      transfer("drop", [await png(`${"a".repeat(119)}😀.png`, "#0a0b0c"), await png("next.png", "#0c0b0a")]),
    );
    await browser.until(card("next"), "the file after the odd name");
    assert.ok(await browser.evaluate(card("aaaaaaaa")));
  });

  test("text on the clipboard goes to the field even when a picture comes with it", async () => {
    const before = await browser.evaluate<string[]>(CARDS);
    const prevented = await browser.evaluate(`(() => {
      const data = new DataTransfer();
      data.setData("text/plain", "words");
      data.items.add(new File([new Uint8Array([1])], "cells.png", { type: "image/png" }));
      const event = new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true });
      document.querySelector("#idea-text").dispatchEvent(event);
      return event.defaultPrevented;
    })()`);
    assert.equal(prevented, false);
    assert.deepEqual(await browser.evaluate(CARDS), before);
  });

  test("the keyboard stays where it was after a save and after more ideas are shown", async () => {
    await browser.evaluate(`document.querySelector("#idea-text").focus()`);
    await browser.type("Saved from the button");
    await browser.key("Tab");
    await browser.key("Enter");
    await browser.until(card("Saved from the button"), "the saved idea");
    assert.equal(await browser.evaluate("document.activeElement.textContent"), "Save draft");
    await browser.open(page("harbor"), BOARD);
    await browser.evaluate(`document.querySelector('[data-action="ideas-more"]').focus()`);
    await browser.key("Enter");
    assert.equal(await browser.evaluate("document.activeElement.querySelector('.idea-title')?.textContent"), "Idea 2");
  });

  for (const [project, why] of [
    ["broken", /could not be read/],
    ["orchard", /access/],
  ] as const)
    test(`a board that cannot be added to keeps its one coral control, disabled, with the reason: ${project}`, async () => {
      const at = project === "broken" ? base : closed.base;
      await browser.open(`${at}/p/${project}/ideas`, `document.querySelector("#main .action-reason")`);
      assert.deepEqual(await browser.evaluate(CORAL), ["Add ideas"]);
      assert.ok(await browser.evaluate(`document.querySelector('[data-action="ideas-add"]').disabled`));
      assert.match(await browser.evaluate<string>(`document.querySelector("#main .action-reason").textContent`), why);
      await browser.evaluate(transfer("drop", [await png("late.png", "#445566")]));
      await browser.until("document.querySelector('.toast.error')", "the refusal of the drop");
      assert.ok(await browser.evaluate(`!document.querySelector("dialog[open]")`));
    });

  test("a sentence is kept as a draft and the field is ready for the next", async () => {
    await browser.evaluate(`document.querySelector("#idea-text").focus()`);
    await browser.type("Every prop looks repaired once");
    await browser.key("Enter");
    await browser.until(card("Every prop looks repaired once"), "the written idea");
    assert.equal(await browser.evaluate("document.querySelector('#idea-text').value"), "");
    assert.equal(await browser.evaluate("document.activeElement.id"), "idea-text");
  });

  test("a browser with no secret reads the board, is asked when it adds, and drops a refused secret at once", async () => {
    await keepSecret(undefined);
    await browser.open(page("orchard"), BOARD);
    const before = await browser.evaluate<string[]>(CARDS);
    await browser.evaluate(
      transfer("drop", [await png("locked.png", "#010203"), await png("locked-too.png", "#030201")]),
    );
    await browser.until(DIALOG, "the secret dialog");
    await browser.evaluate(`${DIALOG}.value = "wrong"`);
    await browser.confirm("the wrong secret");
    await browser.until(`${DIALOG} && document.querySelector("dialog [role=alert]")`, "the refusal");
    assert.equal(await browser.evaluate(`localStorage.getItem("thurcast-fleet-secret")`), null);
    await browser.evaluate(`document.querySelector('dialog[open] button[value="cancel"]').click()`);
    await browser.until(
      "document.querySelector('[data-action=\"ideas-tray-done\"]')",
      "both files to be refused at once",
    );
    assert.equal(await browser.evaluate("document.querySelectorAll('.idea-upload').length"), 2);
    assert.ok(await browser.evaluate(`!document.querySelector("dialog[open]")`), "one question for the whole drop");
    assert.match(await browser.evaluate<string>("document.querySelector('.idea-tray').textContent"), /secret/);
    assert.deepEqual(await browser.evaluate(CARDS), before);
  });

  test("a GIF plays on its card and holds its first still under reduced motion", async () => {
    const shown = `${card("Lantern loop")}.querySelector("img").currentSrc`;
    await browser.until(shown, "the GIF");
    assert.match(await browser.evaluate<string>(shown), /\/original$/);
    await browser.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    try {
      await browser.until(`${shown}.endsWith("still-1.png")`, "the still");
    } finally {
      await browser.send("Emulation.setEmulatedMedia", { features: [] });
    }
  });

  test("a group shows twelve ideas and offers the rest", async () => {
    await browser.open(page("harbor"), BOARD);
    assert.equal((await browser.evaluate<string[]>(CARDS)).length, 12);
    assert.equal((await browser.evaluate<string[]>(CARDS))[0], "Idea 14", "the newest comes first");
    await browser.evaluate(`document.querySelector('[data-action="ideas-more"]').click()`);
    assert.equal((await browser.evaluate<string[]>(CARDS)).length, 15);
  });

  test("an idea an agent adds shows up without a reload", async () => {
    await browser.open(page("valley"), EMPTY);
    const added = await fetch(`${base}/p/valley/api/references`, {
      method: "POST",
      headers: {
        origin: base,
        "content-type": "application/json",
        "x-thurcast-fleet": "1",
        "x-thurcast-secret": SECRET,
      },
      body: JSON.stringify({ title: "From elsewhere", note: "Added by another caller" }),
    });
    assert.equal(added.status, 200);
    await browser.until(card("From elsewhere"), "the idea added elsewhere");
    assert.equal(
      await browser.evaluate("document.querySelector('.place-lead').textContent"),
      "No idea is ready yet. 1 draft waits for you.",
    );
  });
});
