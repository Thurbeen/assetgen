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
const PLACES = ["Ideas", "Pipeline", "Review", "Assets", "Activity", "Settings"];

const CORAL = `(() => {
  const visible = (e) => { const r = e.getBoundingClientRect(); return r.width > 1 && r.height > 1 && getComputedStyle(e).visibility !== "hidden" && !e.closest("details:not([open]) > :not(summary)"); };
  const probe = document.createElement("i");
  probe.style.color = "var(--coral)";
  document.body.append(probe);
  const tone = getComputedStyle(probe).color;
  probe.remove();
  return [...document.querySelectorAll("body *")].filter(visible).filter((e) => getComputedStyle(e).backgroundColor === tone).map((e) => e.textContent.trim());
})()`;
const card = (title: string) =>
  `[...document.querySelectorAll(".idea-card")].find((c) => c.textContent.includes(${JSON.stringify(title)}))`;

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
    await addReference(few, {
      ...ready,
      bytes: await flatPng("#33aa55"),
      title: "Rope coil",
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
        fleet: { access: { secret_file: join(root, "secret") } },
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
  });

  for (const viewport of [DESKTOP, PHONE]) {
    test(`the board draws its groups and the menu its six places at ${viewport.name}`, async () => {
      await browser.viewport(viewport);
      await browser.open(page("orchard"), BOARD);
      const drawn = await browser.evaluate<Record<string, unknown>>(`({
        title: document.querySelector("main h1").textContent.trim(),
        places: [...document.querySelectorAll("#side .side-nav a")].map((a) => a.dataset.entry),
        here: document.querySelector('#side [aria-current="page"]').dataset.entry,
        sideways: document.documentElement.scrollWidth > innerWidth,
        groups: [...document.querySelectorAll(".idea-group-name")].map((h) => h.textContent.trim()),
        head: document.querySelector(".idea-without-asset h2").textContent.trim(),
        states: [...document.querySelectorAll(".idea-card [data-state]")].map((c) => c.textContent.trim()),
        agents: [...document.querySelectorAll(".idea-card")].filter((c) => c.querySelector(".idea-agent")).length,
      })`);
      assert.deepEqual(drawn, {
        title: "Ideas",
        places: PLACES,
        here: "Ideas",
        sideways: false,
        groups: ["Not grouped", "Dock props", "Lighthouse", "Lighthouse"],
        head: "No asset yet 4",
        states: ["Draft", "Ready", "Ready", "Draft"],
        agents: 2,
      });
      assert.deepEqual(await browser.evaluate(CORAL), []);
    });

    test(`an empty project shows one sentence and one coral button at ${viewport.name}`, async () => {
      await browser.viewport(viewport);
      await browser.open(page("meadow"), EMPTY);
      const text = await browser.evaluate<string[]>(
        `[...document.querySelectorAll("#main .empty-state p")].map((p) => p.textContent.trim())`,
      );
      assert.equal(text.length, 1, text.join(" | "));
      assert.match(text[0] as string, /^[^.!?]+[.!?]$/);
      assert.deepEqual(await browser.evaluate(CORAL), ["Copy for the chat"]);
      assert.ok(await browser.evaluate("document.documentElement.scrollWidth <= innerWidth"));
    });
  }

  for (const [project, why] of [
    ["broken", /could not be read/],
    ["orchard", /access/],
  ] as const)
    test(`a board that cannot be changed says why: ${project}`, async () => {
      const at = project === "broken" ? base : closed.base;
      await browser.open(`${at}/p/${project}/ideas`, `document.querySelector("#main .action-reason")`);
      assert.match(await browser.evaluate<string>(`document.querySelector("#main .action-reason").textContent`), why);
    });

  for (const [width, title] of [360, 390].flatMap((each) => [
    [each, "Lantern loop"] as const,
    [each, "Rope coil"] as const,
  ]))
    test(`a card an agent added keeps its state, its mark and its short name apart at ${width} px: ${title}`, async () => {
      await browser.viewport({ ...PHONE, width });
      await browser.open(page("orchard"), BOARD);
      const drawn = await browser.evaluate<Record<string, boolean>>(`(() => {
        const one = ${card(title)};
        const at = (part) => one.querySelector(part).getBoundingClientRect();
        const [facts, chip, agent, short] = [".idea-facts", ".state-chip", ".idea-agent", ".idea-short"].map(at);
        return { oneLine: agent.height < 20, inside: agent.right <= facts.right + 0.5, afterChip: agent.left >= chip.right, clear: short.top >= agent.bottom - 1 };
      })()`);
      assert.deepEqual(drawn, { oneLine: true, inside: true, afterChip: true, clear: true });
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
