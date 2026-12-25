import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { addReference, readLibrary, removeReference } from "../../core/src/references/library.ts";
import type { Reference } from "../../core/src/schema/references.ts";
import { flatPng } from "../../core/test/references/pictures.ts";
import { makeWorld, tempDir } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const sized = (name: string) => VIEWPORTS.find((v) => v.name === name) as Viewport;
const DESKTOP = sized("desktop");
const PHONE = sized("phone-390");
const SECRET = "s3cret-for-editing";
const PANEL = "document.querySelector('.idea-panel')";
const CARDS = `[...document.querySelectorAll(".idea-card .idea-title")].map((t) => t.textContent.trim())`;
const press = (label: string, within = "document") =>
  `[...${within}.querySelectorAll("button")].find((b) => b.textContent.trim().startsWith(${JSON.stringify(label)})).click()`;
const colour = (n: number) => `#${(n * 7919 + 4096).toString(16).padStart(6, "0").slice(-6)}`;

describe("the Ideas board: edit and organise", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let server: ChildProcess;
  let base: string;
  const store = makeWorld().store;
  const full = makeWorld().store;
  const stored = (title: string) => readLibrary(store).find((entry) => entry.title === title) as Reference;
  const open = (title: string) =>
    browser.evaluate(
      `[...document.querySelectorAll(".idea-card")].find((c) => c.querySelector(".idea-title").textContent.trim() === ${JSON.stringify(title)}).querySelector("a").click()`,
    );
  const eventually = async (condition: () => boolean, what: string) => {
    for (const end = Date.now() + 5000; !condition(); ) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  const fill = (field: string, value: string) =>
    browser.evaluate(`(() => {
      const field = document.querySelector(${JSON.stringify(field)});
      field.value = ${JSON.stringify(value)};
      field.dispatchEvent(new Event("input", { bubbles: true }));
      field.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);

  before(async () => {
    const by = "owner";
    for (let n = 0; n < 500; n++) {
      const group = `Group ${n % 20}`;
      const title = `Mock ${n}`;
      if (n < 60) await addReference(full, { bytes: await flatPng(colour(n + 100)), title, group: "Pictures", by });
      else await addReference(full, { title, note: title, group, by });
    }
    const root = tempDir("ideas-edit");
    writeFileSync(join(root, "secret"), `${SECRET}\n`);
    const config = join(root, "dashboard.json");
    writeFileSync(
      config,
      JSON.stringify({
        projects: [
          { id: "orchard", name: "Orchard", store },
          { id: "harbor", name: "Harbor", store: full },
        ],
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
    const by = "owner";
    for (const { id } of readLibrary(store)) await removeReference(store, id);
    for (let n = 0; n < 6; n++)
      await addReference(store, {
        bytes: await flatPng(colour(n)),
        title: `Lead ${n}`,
        group: "Leads",
        state: "ready",
        pinned: true,
        by,
      });
    await addReference(store, { bytes: await flatPng(colour(20)), title: "Crate", group: "Dock", by });
    await addReference(store, { bytes: await flatPng(colour(21)), title: "Rope", group: "Dock", by });
    await addReference(store, { title: "Small boats", note: "Small boats only", by });
    await browser.viewport(DESKTOP);
    await browser.open(`${base}/p/orchard/ideas`, "document.querySelectorAll('.idea-card').length === 9");
  });

  test("the panel edits an idea, and what it saves is on the card with no reload", async () => {
    await browser.evaluate("window.sameVisit = true");
    await open("Crate");
    await browser.until(PANEL, "the panel");
    await fill("#idea-title", "Crate stack");
    await fill("#idea-note", "Chunky planks");
    await fill("#idea-source", "a sketch of mine");
    await browser.evaluate(press("lighting", PANEL));
    await eventually(() => stored("Crate stack")?.source === "a sketch of mine", "the edits to be stored");
    await eventually(() => !stored("Crate stack").takes.includes("lighting"), "what to take to be stored");
    assert.equal(stored("Crate stack").note, "Chunky planks");
    assert.ok((await browser.evaluate<string[]>(CARDS)).includes("Crate stack"));

    await browser.evaluate(press("Ready", PANEL));
    await browser.until(
      `[...document.querySelectorAll(".idea-group")].find((g) => g.dataset.group === "Dock").querySelector(".idea-count").textContent === "1 of 2 ready"`,
      "the count to follow",
    );
    assert.equal(stored("Crate stack").state, "ready");
    assert.match(await browser.evaluate<string>("document.querySelector('.place-lead').textContent"), /^7 ready/);
    assert.equal(await browser.evaluate("window.sameVisit"), true);
  });

  for (const viewport of [DESKTOP, PHONE])
    test(`a card and the panel show the short name an agent is given, and it opens the idea at ${viewport.name}`, async () => {
      await browser.viewport(viewport);
      const { id } = stored("Rope");
      const short = id.slice(0, 4);
      const card = `.idea-card[data-idea="${id}"] .idea-short`;
      for (const [address, name] of [
        ["ideas", card],
        [`ideas?idea=${short}`, ".idea-panel .idea-short"],
      ]) {
        await browser.open(`${base}/p/orchard/${address}`, `document.querySelector(${JSON.stringify(name)})`);
        const shown = await browser.evaluate<Record<string, unknown>>(`(() => {
          const name = document.querySelector(${JSON.stringify(name)});
          getSelection().selectAllChildren(name);
          return { text: name.textContent, selected: getSelection().toString(), face: getComputedStyle(name).fontFamily, inControl: Boolean(name.closest("a, button")) };
        })()`);
        assert.deepEqual([shown.text, shown.selected, shown.inControl], [short, short, false]);
        assert.match(String(shown.face), /JetBrains Mono/);
      }
      assert.equal(await browser.evaluate("document.querySelector('#idea-title').value"), "Rope");
      assert.equal(await browser.evaluate("new URLSearchParams(location.search).get('idea')"), id);
      assert.ok(await browser.evaluate("document.documentElement.scrollWidth <= innerWidth"));
    });

  test("every picture card gives what to take one line of its own", async () => {
    await browser.viewport(PHONE);
    await browser.open(`${base}/p/orchard/ideas`, "document.querySelectorAll('.idea-card').length === 9");
    const heights = await browser.evaluate<number[]>(
      `[...document.querySelectorAll(".idea-takes")].map((t) => Math.round(t.getBoundingClientRect().height))`,
    );
    assert.equal(heights.length, 8);
    assert.equal(new Set(heights).size, 1, heights.join());
    const under = await browser.evaluate<boolean>(
      `[...document.querySelectorAll(".idea-takes")].every((t) => t.getBoundingClientRect().top >= t.previousElementSibling.getBoundingClientRect().bottom)`,
    );
    assert.ok(under);
  });

  const titled = async (title: string) => {
    await open("Crate");
    await browser.until(PANEL, "the panel");
    await browser.clickAt("#idea-title");
    await browser.evaluate(`document.querySelector("#idea-title").select()`);
    await browser.type(title);
  };
  const slowEdits = (answer: string) =>
    browser.evaluate(`(() => {
      const send = window.fetch;
      window.fetch = async (...asked) => String(asked[0]).endsWith("/references/edit") ? (${answer})(() => send(...asked)) : send(...asked);
    })()`);

  test("the first click and the first Tab after typing do their work", async () => {
    await titled("Crate, clicked");
    await browser.clickAt('.idea-panel [data-action="idea-state"][data-value="ready"]');
    await eventually(
      () => stored("Crate, clicked")?.state === "ready",
      "one click to save the title and mark it ready",
    );
    await browser.clickAt("#idea-title");
    await browser.type("!");
    await browser.key("Tab");
    await browser.type("typed after Tab");
    await browser.clickAt('.idea-panel [data-action="idea-close"]');
    await browser.until(`!${PANEL}`, "one click to close");
    await eventually(() => readLibrary(store).some(({ note }) => note === "typed after Tab"), "the note after Tab");
  });

  test("a refused text stays in its field with the reason, and can be sent again", async () => {
    await slowEdits("async (send) => { if (window.down) throw new Error('down'); return send(); }");
    await browser.evaluate("window.down = true");
    await titled("Kept through a refusal");
    await browser.key("Tab");
    await browser.until(`${PANEL}.querySelector("[role=alert]")`, "the reason");
    assert.equal(await browser.evaluate(`document.querySelector("#idea-title").value`), "Kept through a refusal");
    await browser.evaluate("window.down = false");
    await browser.clickAt('.idea-panel [data-action="idea-retry"]');
    await eventually(() => stored("Kept through a refusal") !== undefined, "the second try");
    await browser.evaluate("window.down = true");
    await browser.clickAt("#idea-title");
    await browser.type("?");
    await browser.key("Escape");
    await browser.until("document.querySelector('.toast.error')", "the reason once the panel is closed");
  });

  test("a refused text corrected before Try again is saved as corrected", async () => {
    await slowEdits("async (send) => { if (window.down) throw new Error('down'); return send(); }");
    await browser.evaluate("window.down = true");
    await titled("Refused once");
    await browser.key("Tab");
    await browser.until(`${PANEL}.querySelector("[role=alert]")`, "the reason");
    await browser.evaluate("window.down = false");
    await browser.clickAt("#idea-title");
    await browser.evaluate(`document.querySelector("#idea-title").select()`);
    await browser.type("Corrected");
    await browser.clickAt('.idea-panel [data-action="idea-retry"]');
    await eventually(() => stored("Corrected") !== undefined, "the corrected title");
    await browser.until(`!${PANEL}.querySelector("[role=alert]")`, "the reason to go");
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(stored("Corrected"), "nothing is sent over the corrected title");
  });

  test("an older refusal gives way to a newer text that was saved", async () => {
    await slowEdits(
      "async (send) => { const fails = !window.failed; window.failed = true; await new Promise((r) => setTimeout(r, 300)); if (fails) throw new Error('down'); return send(); }",
    );
    await titled("Older");
    await browser.key("Tab");
    await browser.clickAt("#idea-title");
    await browser.evaluate(`document.querySelector("#idea-title").select()`);
    await browser.type("Newer");
    await browser.key("Tab");
    await eventually(() => stored("Newer") !== undefined, "the newer title");
    await browser.until(`!${PANEL}.querySelector("[role=alert]")`, "the older reason to go");
    assert.equal(await browser.evaluate(`document.querySelector("#idea-title").value`), "Newer");
  });

  test("quick changes to what to take end as they were pressed", async () => {
    await slowEdits("async (send) => { await new Promise((r) => setTimeout(r, 300)); return send(); }");
    await open("Crate");
    await browser.until(PANEL, "the panel");
    const take = (name: string) => browser.clickAt(`.idea-panel [data-action="idea-take"][data-value="${name}"]`);
    await take("palette");
    await take("lighting");
    await new Promise((r) => setTimeout(r, 450));
    await take("shape");
    await eventually(() => stored("Crate").takes.includes("shape"), "the last change");
    assert.deepEqual([...stored("Crate").takes].sort(), ["material", "shape"]);
  });

  test("a page load that ends during a press keeps the click", async () => {
    await browser.evaluate(`(() => {
      const send = window.fetch;
      const held = new Promise((done) => { window.answer = done; });
      window.fetch = async (...asked) => {
        if (String(asked[0]).endsWith("/api/references")) await held;
        return send(...asked);
      };
    })()`);
    await addReference(store, { title: "Buoy", note: "Added by an agent", by: "agent" });
    await open("Crate");
    await browser.until(PANEL, "the panel");
    const lighting = `document.querySelector('.idea-panel [data-action="idea-take"][data-value="lighting"]')`;
    const point = await browser.evaluate<{ x: number; y: number }>(
      `(() => { ${lighting}.scrollIntoView({ block: "nearest" }); const r = ${lighting}.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
    );
    const mouse = (type: string) =>
      browser.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
    await mouse("mousePressed");
    await browser.evaluate("window.answer()");
    await new Promise((loaded) => setTimeout(loaded, 700));
    await mouse("mouseReleased");
    await eventually(() => !stored("Crate").takes.includes("lighting"), "the click to be kept");
    await browser.until(`${CARDS}.includes("Buoy")`, "the idea the load found");
  });

  test("a press whose release is lost does not keep the old tab on screen", async () => {
    await browser.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      ...(await browser.evaluate<{ x: number; y: number }>(
        `(() => { const r = document.querySelector("main h1").getBoundingClientRect(); return { x: r.left + 5, y: r.top + 5 }; })()`,
      )),
      button: "left",
      clickCount: 1,
    });
    await browser.evaluate(`document.querySelector('.idea-tabs a[href*="tab=direction"]').click()`);
    await browser.until(
      `document.querySelector('.idea-tabs a[href*="tab=direction"]').getAttribute("aria-current")`,
      "the tab of the address",
    );
  });

  test("a selection acts only on the ideas the filters show", async () => {
    await browser.evaluate(press("Select"));
    for (const title of ["Crate", "Small boats"])
      await browser.evaluate(
        `[...document.querySelectorAll(".idea-card")].find((c) => c.textContent.includes("${title}")).querySelector("button").click()`,
      );
    await browser.evaluate(press("Text"));
    const bar = "document.querySelector('.idea-bar')";
    assert.match(await browser.evaluate<string>(`${bar}.textContent`), /1 selected/);
    await browser.evaluate(press("Remove", bar));
    await browser.confirm("the removal");
    await eventually(() => readLibrary(store).length === 8, "the removal");
    assert.ok(stored("Crate"), "the hidden idea stays");
    await browser.evaluate(press("Text"));
  });

  test("an idea removed elsewhere closes its panel and says so", async () => {
    await open("Rope");
    await browser.until(PANEL, "the panel");
    await removeReference(store, stored("Rope").id);
    await browser.until(
      `!${PANEL} && document.querySelector(".toast")?.textContent.includes("Rope")`,
      "the notice",
      10_000,
    );
    assert.equal(await browser.evaluate("location.search"), "");
  });

  test("an idea removed elsewhere while a note is typed gives one notice, whichever refresh finds it", async () => {
    await browser.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        const Source = window.EventSource;
        window.EventSource = class extends Source {
          constructor(...given) {
            super(...given);
            window.live = this;
            this.addEventListener("update", ({ data }) => { window.lastUpdate = data; });
          }
        };
      })()`,
    });
    await browser.open(`${base}/p/orchard/ideas`, "document.querySelectorAll('.idea-card').length === 9");
    await open("Rope");
    await browser.until(`${PANEL} && window.lastUpdate`, "the panel and a live update", 20_000);
    await browser.evaluate(`(() => {
      window.notices = [];
      new MutationObserver((seen) => {
        for (const { addedNodes } of seen)
          for (const node of addedNodes) if (node.classList?.contains("toast")) window.notices.push(node.textContent);
      }).observe(document.body, { childList: true, subtree: true });
    })()`);
    await browser.clickAt("#idea-note");
    await browser.type("half a note");
    await removeReference(store, stored("Rope").id);
    await browser.evaluate(`(() => {
      const update = JSON.parse(window.lastUpdate);
      update.summary.counts.review = (update.summary.counts.review ?? 0) + 1;
      window.live.dispatchEvent(new MessageEvent("update", { data: JSON.stringify(update) }));
    })()`);
    await browser.until("window.notices.length > 0 && location.search === ''", "the notice", 10_000);
    await new Promise((r) => setTimeout(r, 500));
    const notices = await browser.evaluate<string[]>("window.notices");
    assert.equal(notices.length, 1, notices.join(" | "));
    assert.match(notices[0], /Rope/);
  });

  test("an idea moves to a new group from the panel", async () => {
    await open("Rope");
    await browser.until(PANEL, "the panel");
    await browser.evaluate(`(() => {
      const field = document.querySelector("#idea-group");
      field.selectedIndex = field.options.length - 1;
      field.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    await browser.until("document.querySelector('dialog[open] input[name=group]')", "the name of the group");
    await browser.evaluate("document.querySelector('dialog[open] input[name=group]').value = 'Rigging'");
    await browser.confirm("the new group");
    await eventually(() => stored("Rope").group === "Rigging", "the new group");
    await browser.until(`document.querySelector('.idea-group[data-group="Rigging"]')`, "the group on the board");
  });

  test("a seventh leading idea is refused with a sentence, and a draft or a written idea cannot lead", async () => {
    await open("Crate");
    await browser.until(PANEL, "the panel");
    const lead = `[...${PANEL}.querySelectorAll("button")].find((b) => b.textContent.includes("Lead"))`;
    assert.equal(await browser.evaluate(`${lead}.disabled`), true, "a draft cannot lead");
    await browser.evaluate(press("Ready", PANEL));
    await browser.until(`!${lead}.disabled`, "a ready picture may lead");
    await browser.evaluate(`${lead}.click()`);
    await browser.until(`${PANEL}.querySelector("[role=alert]")`, "the refusal");
    assert.match(await browser.evaluate<string>(`${PANEL}.querySelector("[role=alert]").textContent`), /6/);
    assert.equal(stored("Crate").pinned, false);
    await open("Small boats");
    await browser.until(`${PANEL}.textContent.includes("Written idea")`, "the written idea");
    assert.equal(await browser.evaluate(`Boolean(${lead})`), false, "a written idea has no such button");
  });

  test("a group is renamed, marked ready, and folded for the next visit", async () => {
    const dock = `document.querySelector('.idea-group[data-group="Dock"]')`;
    await browser.evaluate(press("Mark 2 ready", dock));
    await browser.until(`${dock}.querySelector(".idea-count").textContent === "2 of 2 ready"`, "both to be ready");
    await browser.evaluate(press("Rename", dock));
    await browser.until("document.querySelector('dialog[open] input[name=group]')", "the new name");
    await browser.evaluate("document.querySelector('dialog[open] input[name=group]').value = 'Harbour'");
    await browser.confirm("the new name");
    const harbour = `document.querySelector('.idea-group[data-group="Harbour"]')`;
    await browser.until(harbour, "the renamed group");
    assert.equal(stored("Crate").group, "Harbour");
    await browser.evaluate(`${harbour}.querySelector("[data-action=ideas-fold]").click()`);
    assert.equal(await browser.evaluate(`${harbour}.querySelectorAll(".idea-card").length`), 0);
    await browser.open(`${base}/p/orchard/ideas`, harbour);
    assert.equal(await browser.evaluate(`${harbour}.querySelectorAll(".idea-card").length`), 0);
    await browser.evaluate(`${harbour}.querySelector("[data-action=ideas-fold]").click()`);
  });

  test("several ideas are chosen, grouped, marked ready and removed together", async () => {
    const choose = (title: string) =>
      browser.evaluate(
        `[...document.querySelectorAll(".idea-card")].find((c) => c.textContent.includes(${JSON.stringify(title)})).querySelector("button").click()`,
      );
    const bar = "document.querySelector('.idea-bar')";
    await browser.evaluate(press("Select"));
    await choose("Crate");
    await choose("Small boats");
    assert.match(await browser.evaluate<string>(`${bar}.textContent`), /2 selected/);
    await browser.evaluate(press("Group", bar));
    await browser.until("document.querySelector('dialog[open] input[name=group]')", "the group's name");
    await browser.evaluate("document.querySelector('dialog[open] input[name=group]').value = 'First'");
    await browser.confirm("the group");
    await eventually(() => stored("Crate").group === "First" && stored("Small boats").group === "First", "the group");
    await browser.until(`!${bar}.querySelector("button").disabled`, "the bar to be free");
    await browser.evaluate(press("Mark ready", bar));
    await eventually(() => stored("Crate").state === "ready" && stored("Small boats").state === "ready", "the state");
    await browser.until(`!${bar}.querySelector("button").disabled`, "the bar to be free");
    await browser.evaluate(press("Remove", bar));
    await browser.confirm("the removal");
    await eventually(() => readLibrary(store).length === 7, "the removal");
    await browser.until("document.querySelectorAll('.idea-card').length === 7", "the cards to go");
  });

  test("search, the state and the kind narrow the board", async () => {
    await browser.evaluate(press("Drafts"));
    assert.deepEqual((await browser.evaluate<string[]>(CARDS)).sort(), ["Crate", "Rope", "Small boats"]);
    await browser.evaluate(press("Text"));
    assert.deepEqual(await browser.evaluate(CARDS), ["Small boats"]);
    await browser.evaluate(press("Text"));
    await browser.evaluate(press("All"));
    await browser.evaluate(`document.querySelector("#idea-search").focus()`);
    await browser.type("rop");
    await browser.until(`${CARDS}.join() === "Rope"`, "the search");
    assert.equal(await browser.evaluate("document.activeElement.id"), "idea-search");
    await browser.type("zzz");
    await browser.until(`document.querySelector("#main").textContent.includes("No idea matches")`, "the sentence");
  });

  test("with 500 ideas the first paint asks for twelve pictures of a group at most", async () => {
    await browser.open(`${base}/p/harbor/ideas`, "document.querySelector('.idea-card')");
    assert.equal(
      await browser.evaluate(`document.querySelectorAll('.idea-group[data-group="Pictures"] img').length`),
      12,
    );
    assert.ok(
      (await browser.evaluate<number>(
        "Math.max(...[...document.querySelectorAll('.idea-group')].map((g) => g.querySelectorAll('.idea-card').length))",
      )) <= 12,
    );
  });

  test("on a phone the panel is a full sheet that Escape and Back close, keeping what was typed", async () => {
    await browser.viewport(PHONE);
    await browser.open(`${base}/p/orchard/ideas`, "document.querySelectorAll('.idea-card').length === 9");
    for (const [close, typed] of [
      ["Escape", "Crate one"],
      ["Back", "Crate two"],
    ] as const) {
      await open(close === "Escape" ? "Crate" : "Crate one");
      await browser.until(PANEL, "the sheet");
      const box = await browser.evaluate<{ left: number; width: number; sideways: boolean }>(
        `(() => { const r = ${PANEL}.getBoundingClientRect(); return { left: r.left, width: r.width, sideways: document.documentElement.scrollWidth > innerWidth }; })()`,
      );
      assert.deepEqual(box, { left: 0, width: PHONE.width, sideways: false });
      await browser.evaluate(`document.querySelector("#idea-title").select()`);
      await browser.type(typed);
      if (close === "Escape") await browser.key("Escape");
      else await browser.evaluate("history.back()");
      await browser.until(`!${PANEL}`, `${close} to close the sheet`);
      await eventually(() => stored(typed) !== undefined, `what was typed before ${close}`);
    }
  });

  test("a request that names a Fleet Task cannot mark an idea ready or make it lead", async () => {
    for (const edit of [{ state: "ready" }, { pinned: true }]) {
      const res = await fetch(`${base}/p/orchard/api/references/edit`, {
        method: "POST",
        headers: {
          origin: base,
          "content-type": "application/json",
          "x-thurcast-fleet": "1",
          "x-thurcast-secret": SECRET,
          "x-thurcast-task": "art-scout",
        },
        body: JSON.stringify({ id: stored("Crate").id, ...edit }),
      });
      assert.equal(res.status, 403);
    }
    assert.equal(stored("Crate").state, "draft");
  });
});
