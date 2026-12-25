import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { scratchFolder, writePng } from "../../core/test/mesh/shapes.ts";
import { batch, stage } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { answer, emptyProject, fileOf, type Side } from "./command-support.ts";
import { startDashboard } from "./dashboard-server.ts";
import { bigIdeasStore, MOSTLY_WITHOUT_ASSETS } from "./ideas-store.ts";

const chromium = findChromium();
const skip = chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks";
const sized = (name: string) => VIEWPORTS.find((v) => v.name === name) as Viewport;
const SIDEWAYS = "document.documentElement.scrollWidth - document.documentElement.clientWidth";
const STATES_ARRIVED = "document.querySelector('.asset-tile .state-chip')";
const LIVE_UPDATE_MS = 20_000;
const SECRET = "synthetic-board-secret";
const HEIGHT_WITH_A_ROW_PER_GROUP = { desktop: 34_222, "phone-390": 41_790 };

describe("the Ideas board of a project whose groups mostly have no asset", { skip }, () => {
  let browser: Browser;
  let server: ChildProcess;
  let ideas: string;

  before(async () => {
    const at = await bigIdeasStore(MOSTLY_WITHOUT_ASSETS);
    const dashboard = await startDashboard(["--config", at.config]);
    server = dashboard.server;
    ideas = `${dashboard.base}/p/demo/ideas`;
    browser = await Browser.launch(chromium as string);
  });

  after(async () => {
    await browser?.close();
    server?.kill();
  });

  for (const [name, before] of Object.entries(HEIGHT_WITH_A_ROW_PER_GROUP))
    test(`every idea is seen without a click in a third of the height of a row per group, at ${name}`, async () => {
      await browser.viewport(sized(name));
      await browser.open(ideas, STATES_ARRIVED);
      const drawn = await browser.evaluate<Record<string, number>>(`(() => {
        const inGrid = [...document.querySelectorAll(".idea-without-asset .idea-card")];
        const shown = (element) => element !== null && element.getBoundingClientRect().height > 0;
        return {
          rows: document.querySelectorAll(".idea-group").length,
          rowsWithNoAsset: [...document.querySelectorAll(".idea-group")].filter((row) => !row.querySelector(".asset-tile")).length,
          cards: [...document.querySelectorAll(".idea-card")].filter(shown).length,
          inGrid: inGrid.length,
          counted: Number(document.querySelector(".idea-without-asset .idea-count").textContent),
          named: inGrid.filter((card) => shown(card.querySelector(".idea-group-name")) && card.querySelector(".idea-group-name").textContent === card.dataset.group).length,
          sideways: ${SIDEWAYS},
        };
      })()`);
      const { inGrid } = drawn;
      assert.deepEqual(drawn, {
        rows: MOSTLY_WITHOUT_ASSETS.groupsWithAssets,
        rowsWithNoAsset: 0,
        cards: MOSTLY_WITHOUT_ASSETS.ideas,
        inGrid,
        counted: inGrid,
        named: inGrid,
        sideways: 0,
      });
      await browser.evaluate(
        "(async () => { for (let y = 0; y < document.documentElement.scrollHeight; y += 600) { scrollTo(0, y); await new Promise((drawn) => requestAnimationFrame(drawn)); } })()",
      );
      const height = await browser.evaluate<number>("document.documentElement.scrollHeight");
      assert.ok(height <= before / 3, `${height} px, a third is ${Math.floor(before / 3)} px`);
    });

  test("what an agent does with a command has no control on the board", async () => {
    await browser.viewport(sized("desktop"));
    await browser.open(ideas, STATES_ARRIVED);
    const actions = await browser.evaluate<string[]>(
      `[...new Set([...document.querySelectorAll("#main [data-action]")].map((control) => control.dataset.action))].sort()`,
    );
    assert.deepEqual(actions, ["ideas-assets", "ideas-family", "ideas-fold", "ideas-group-ready", "ideas-state"]);
    assert.deepEqual(await browser.evaluate(`[...document.querySelectorAll("#main input")].map(({ id }) => id)`), [
      "idea-search",
    ]);
    assert.equal(
      await browser.evaluate("document.querySelectorAll('#idea-files, .start-steps, #main form').length"),
      0,
    );
    assert.doesNotMatch(await browser.evaluate<string>("document.querySelector('#main').textContent"), /for an agent/i);
  });
});

describe("what waits for the person, first on the Ideas board", { skip }, () => {
  let browser: Browser;
  let server: ChildProcess;
  let at: Side;
  let ideas: string;
  const LINE = "document.querySelector('#main .idea-waiting')";
  const dock = `document.querySelector('.idea-group[data-group="Dock"]')`;

  before(async () => {
    at = emptyProject();
    const lantern = answer<{ id: string }>(
      at,
      "idea",
      "add",
      "--title",
      "Lantern",
      "--note",
      "Brass",
      "--group",
      "Dock",
    );
    answer(at, "idea", "ready", lantern.id);
    for (let n = 0; n < 13; n++)
      answer(at, "idea", "add", "--title", `Rope ${n}`, "--note", "Thick rope", "--group", "Dock");
    answer(
      at,
      "asset",
      "propose",
      fileOf("rows.json", [{ name: "rope-coil", kind: "prop", prompt: "A rope coil", entries: [lantern.id] }]),
    );
    const secret = join(scratchFolder(), "secret");
    writeFileSync(secret, `${SECRET}\n`);
    const config = JSON.parse(readFileSync(at.config, "utf8"));
    writeFileSync(at.config, JSON.stringify({ ...config, fleet: { access: { secret_file: secret } } }));
    const dashboard = await startDashboard(["--config", at.config]);
    server = dashboard.server;
    ideas = `${dashboard.base}/p/demo/ideas`;
    browser = await Browser.launch(chromium as string);
    await browser.viewport(sized("desktop"));
  });

  after(async () => {
    await browser?.close();
    server?.kill();
  });

  test("nothing is said when nothing waits", async () => {
    await browser.open(ideas, "document.title.includes('Demo') && document.querySelector('.idea-card')");
    assert.equal(await browser.evaluate(LINE), null);
    assert.doesNotMatch(
      await browser.evaluate<string>("document.querySelector('#main').textContent"),
      /Waiting for you/,
    );
  });

  test("a group shows twelve ideas, offers the rest, and stays folded for the next visit", async () => {
    await browser.open(ideas, dock);
    const cards = `${dock}.querySelectorAll(".idea-card").length`;
    assert.equal(await browser.evaluate(cards), 12);
    await browser.evaluate(`${dock}.querySelector('[data-action="ideas-more"]').focus()`);
    await browser.key("Enter");
    assert.equal(await browser.evaluate(cards), 14);
    assert.equal(await browser.evaluate("document.activeElement.querySelector('.idea-title')?.textContent"), "Rope 0");
    await browser.evaluate(`${dock}.querySelector('[data-action="ideas-fold"]').click()`);
    await browser.open(ideas, dock);
    assert.equal(await browser.evaluate(cards), 0);
    await browser.evaluate(`${dock}.querySelector('[data-action="ideas-fold"]').click()`);
  });

  const ready = `${dock}.querySelector('[data-action="ideas-group-ready"]')`;
  const draftsStored = () =>
    answer<{ entries: { state: string }[] }>(at, "idea", "list").entries.filter(({ state }) => state === "draft")
      .length;

  test("a person who gives no secret is asked once for a whole group, and nothing is marked", async () => {
    await browser.open(ideas, dock);
    await browser.evaluate(`${ready}.click()`);
    await browser.until("document.querySelector('dialog[open] input[name=secret]')", "the secret dialog");
    await browser.evaluate(`document.querySelector('dialog[open] button[value="cancel"]').click()`);
    await browser.until("document.querySelector('.toast.error')", "the refusal");
    await browser.until(`${ready}?.disabled === false`, "the button to be free");
    assert.equal(await browser.evaluate("document.querySelector('dialog[open]')"), null);
    assert.equal(await browser.evaluate("document.querySelectorAll('.toast.error').length"), 1);
    assert.equal(draftsStored(), 13);
  });

  test("Mark group ready on a row marks the drafts it was drawn with, and leaves one that came since", async () => {
    await browser.evaluate(`localStorage.setItem("thurcast-fleet-secret", ${JSON.stringify(SECRET)})`);
    await browser.open(ideas, dock);
    await browser.evaluate(`window.drawnButton = ${ready}`);
    answer(at, "idea", "add", "--title", "Late rope", "--note", "Thin rope", "--group", "Dock");
    await browser.until(
      `${dock}.querySelector(".idea-count").textContent === "1 of 15 ready"`,
      "the late idea",
      10_000,
    );
    await browser.evaluate(`(() => {
      const now = ${ready};
      now.replaceWith(window.drawnButton);
      window.drawnButton.focus();
      window.drawnButton.click();
    })()`);
    await browser.until(`${dock}.querySelector(".idea-count").textContent === "14 of 15 ready"`, "the group", 15_000);
    assert.equal(draftsStored(), 1);
    await browser.evaluate(`${ready}.focus()`);
    await browser.key("Enter");
    await browser.until(`${dock}.querySelector(".idea-count").textContent === "15 of 15 ready"`, "the late idea ready");
    await browser.until(`document.activeElement === ${dock}.querySelector(".idea-fold")`, "the focus on the row");
    assert.equal(await browser.evaluate(ready), null);
  });

  test("a direction to confirm and the Review queue's own count are linked on one line", async () => {
    const picture = writePng(scratchFolder(), "drawing", 48, 48, (x, y) => [x * 4, y * 4, 140, 255]);
    const drawn = [{ id: "buoy", kind: "prop", params: { concept: { copies: { "concept.png": picture } } } }];
    answer(
      at,
      "batch",
      "add",
      fileOf("d.json", batch(at.world, "drawn", drawn, [stage("concept", { gate: "owner" })])),
    );
    answer(at, "batch", "run", "drawn");
    const rules = { style: "Painted wood under a low sun.", palette: [], do: [], dont: [] };
    answer(at, "direction", "propose", fileOf("rules.json", rules));
    for (const name of ["desktop", "phone-390"]) {
      await browser.viewport(sized(name));
      await browser.open(ideas, LINE);
      await browser.until(`/direction/.test(${LINE}?.textContent)`, "the direction that waits", LIVE_UPDATE_MS);
      const review = await browser.evaluate<string>(
        "document.querySelector('#side [data-entry=Review] .count').textContent",
      );
      assert.equal(
        await browser.evaluate(`${LINE}.textContent`),
        `Waiting for you: a direction to confirm · ${review} in Review`,
      );
      assert.equal(await browser.evaluate(`${LINE}.previousElementSibling.querySelector("h1").textContent`), "Ideas");
      assert.equal(await browser.evaluate(`${LINE}.querySelectorAll(".badge, .chip").length`), 0);
      assert.ok(await browser.evaluate(`${LINE}.getBoundingClientRect().height < 30`), `${name}: one line`);
      assert.deepEqual(
        await browser.evaluate(`[...${LINE}.querySelectorAll("a")].map((link) => link.getAttribute("href"))`),
        ["/p/demo/ideas?tab=direction", "/p/demo/review"],
      );
    }
    answer(at, "direction", "dismiss", "1");
    await browser.until(
      `/^Waiting for you: \\d+ in Review$/.test(${LINE}?.textContent)`,
      "the direction to go",
      LIVE_UPDATE_MS,
    );
  });
});
