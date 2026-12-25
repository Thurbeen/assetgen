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
      assert.equal(await browser.evaluate("document.querySelector('.idea-panel h2').textContent"), "Rope");
      assert.equal(await browser.evaluate("new URLSearchParams(location.search).get('idea')"), id);
      assert.ok(await browser.evaluate("document.documentElement.scrollWidth <= innerWidth"));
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
    await browser.evaluate(press("More", PANEL));
    const ready = `document.querySelector('.idea-panel [data-action="idea-state"][data-value="ready"]')`;
    const point = await browser.evaluate<{ x: number; y: number }>(
      `(() => { ${ready}.scrollIntoView({ block: "nearest" }); const r = ${ready}.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
    );
    const mouse = (type: string) =>
      browser.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
    await mouse("mousePressed");
    await browser.evaluate("window.answer()");
    await new Promise((loaded) => setTimeout(loaded, 700));
    await mouse("mouseReleased");
    await eventually(() => stored("Crate").state === "ready", "the click to be kept");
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

  test("an idea removed elsewhere gives one notice, whichever refresh finds it", async () => {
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

  test("a seventh leading idea is refused with a sentence, and a draft or a written idea cannot lead", async () => {
    await open("Crate");
    await browser.until(PANEL, "the panel");
    await browser.evaluate(press("More", PANEL));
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
    await browser.evaluate(press("More", PANEL));
    await browser.until(`${PANEL}.querySelector('[data-action="idea-remove"]')`, "what More holds");
    assert.equal(await browser.evaluate(`Boolean(${lead})`), false, "a written idea has no such button");
  });

  test("search and the state narrow the board", async () => {
    await browser.evaluate(press("Drafts"));
    assert.deepEqual((await browser.evaluate<string[]>(CARDS)).sort(), ["Crate", "Rope", "Small boats"]);
    await browser.evaluate(press("All"));
    await browser.evaluate(`document.querySelector("#idea-search").focus()`);
    await browser.type("rop");
    await browser.until(`${CARDS}.join() === "Rope"`, "the search");
    assert.equal(await browser.evaluate("document.activeElement.id"), "idea-search");
    await browser.type("zzz");
    await browser.until(`document.querySelector("#main").textContent.includes("No idea matches")`, "the sentence");
  });

  test("the panel shows the idea as text, and keeps the person's decisions behind More", async () => {
    await addReference(store, {
      bytes: await flatPng(colour(30)),
      title: "Lantern glass",
      note: "The green tint",
      source: "https://example.test/glass?a=1&b=2",
      group: "Dock",
      takes: ["palette", "lighting"],
      by: "owner",
    });
    await browser.until(`${CARDS}.includes("Lantern glass")`, "the idea on the board", 10_000);
    await open("Lantern glass");
    await browser.until(PANEL, "the panel");
    const told = await browser.evaluate<Record<string, unknown>>(`({
      title: ${PANEL}.querySelector("h2").textContent,
      said: [...${PANEL}.querySelectorAll("dt")].map((name) => [name.textContent, name.nextElementSibling.textContent]),
      source: ${PANEL}.querySelector("dd a").getAttribute("href"),
      fields: ${PANEL}.querySelectorAll("input, textarea, select, [data-action=new-asset]").length,
      buttons: [...${PANEL}.querySelectorAll("button")].map((button) => button.textContent.trim()),
    })`);
    assert.deepEqual(told, {
      title: "Lantern glass",
      said: [
        ["What to take from it", "The green tint"],
        ["Take", "palette · lighting"],
        ["Group", "Dock"],
        ["Source", "https://example.test/glass?a=1&b=2"],
      ],
      source: "https://example.test/glass?a=1&b=2",
      fields: 0,
      buttons: ["Close", "Copy for the chat", "More"],
    });

    await browser.clickAt(".idea-panel .idea-more");
    const decisions = `[...${PANEL}.querySelectorAll(".idea-decisions button")].map((button) => button.textContent.trim())`;
    assert.deepEqual(await browser.evaluate(decisions), ["Draft", "Ready", "☆ Lead the direction", "Remove"]);
    await browser.clickAt('.idea-panel [data-action="idea-state"][data-value="ready"]');
    await browser.until(`${PANEL}.querySelector(".idea-standing").textContent === "Image · Ready"`, "the state");
    assert.equal(stored("Lantern glass").state, "ready");
    await open("Rope");
    await browser.until(`${PANEL}.querySelector("h2").textContent === "Rope"`, "another idea");
    await open("Lantern glass");
    await browser.until(`${PANEL}.querySelector("h2").textContent === "Lantern glass"`, "the first idea again");
    assert.deepEqual(await browser.evaluate(decisions), [], "More is closed again");
    await browser.clickAt(".idea-panel .idea-more");
    await browser.evaluate(`document.querySelector('.idea-tabs a[href*="tab=direction"]').click()`);
    await browser.until(`!${PANEL}`, "the Direction tab");
    await browser.evaluate("history.back()");
    await browser.until(PANEL, "the idea again");
    assert.deepEqual(await browser.evaluate(decisions), [], "nor after another tab");
    await browser.clickAt(".idea-panel .idea-more");
    await browser.clickAt('.idea-panel [data-action="idea-remove"]');
    await browser.confirm("the removal");
    await browser.until(`!${PANEL}`, "the panel to close");
    assert.equal(stored("Lantern glass"), undefined);
  });

  test("a source that is no web address is text, not a link", async () => {
    await addReference(store, { title: "Fog", note: "Low fog", source: "javascript:alert(1)", by: "owner" });
    await browser.until(`${CARDS}.includes("Fog")`, "the idea on the board", 10_000);
    await open("Fog");
    await browser.until(`${PANEL}?.textContent.includes("javascript:alert(1)")`, "the source");
    assert.equal(await browser.evaluate(`${PANEL}.querySelector("dd a")`), null);
  });

  test("on a phone the panel is a full sheet that Escape and Back close", async () => {
    await browser.viewport(PHONE);
    await browser.open(`${base}/p/orchard/ideas`, "document.querySelectorAll('.idea-card').length === 9");
    for (const close of ["Escape", "Back"]) {
      await open("Crate");
      await browser.until(PANEL, "the sheet");
      assert.equal(
        await browser.evaluate(`${PANEL}.querySelector(".idea-more").getAttribute("aria-expanded")`),
        "false",
      );
      await browser.evaluate(press("More", PANEL));
      const box = await browser.evaluate<{ left: number; width: number; sideways: boolean }>(
        `(() => { const r = ${PANEL}.getBoundingClientRect(); return { left: r.left, width: r.width, sideways: document.documentElement.scrollWidth > innerWidth || ${PANEL}.scrollWidth > ${PANEL}.clientWidth }; })()`,
      );
      assert.deepEqual(box, { left: 0, width: PHONE.width, sideways: false });
      if (close === "Escape") await browser.key("Escape");
      else await browser.evaluate("history.back()");
      await browser.until(`!${PANEL}`, `${close} to close the sheet`);
    }
  });

  test("a group with no row is marked ready from its first draft, and only when all its drafts are shown", async () => {
    const ready = '.idea-without-asset [data-group="Dock"] [data-action="ideas-group-ready"]';
    const offered = `document.querySelectorAll('${ready}').length`;
    assert.equal(await browser.evaluate(offered), 1);
    assert.equal(await browser.evaluate(`document.querySelector('${ready}').textContent`), "Mark group ready");
    await browser.evaluate(`document.querySelector("#idea-search").focus()`);
    await browser.type("rop");
    await browser.until(`${CARDS}.join() === "Rope"`, "the search");
    assert.equal(await browser.evaluate(offered), 0, "a hidden draft is never marked");
    await browser.evaluate(`(() => {
      const search = document.querySelector("#idea-search");
      search.value = "";
      search.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await browser.until(`${offered} === 1`, "the whole group again");
    await browser.clickAt(ready);
    await eventually(() => stored("Crate").state === "ready" && stored("Rope").state === "ready", "both ready");
    await browser.until(`${offered} === 0`, "the button to go");
    assert.equal(stored("Small boats").state, "draft");
  });

  test("500 ideas with no asset are all on the board, and their pictures load as they come into view", async () => {
    await browser.open(`${base}/p/harbor/ideas`, "document.querySelector('.idea-card')");
    assert.equal(await browser.evaluate(`${CARDS}.length`), 500);
    assert.equal(await browser.evaluate(`document.querySelectorAll('.idea-card img:not([loading="lazy"])').length`), 0);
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
