import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import {
  addBatch,
  batch,
  cli,
  makeWorld,
  readManifestJson,
  review,
  stage,
  started,
  tempDir,
} from "../../core/test/runner/support.ts";
import { Browser, findChromium, markedPng, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const DESKTOP = VIEWPORTS.find((v) => v.name === "desktop") as Viewport;
const PHONES = VIEWPORTS.filter((v) => v.name.startsWith("phone"));
const WAITING = ["dune_vase", "elm_chair", "fern_pot"];
const APPROVED = "amber_lamp";
const APPROVED_IN_A_CHAT = "birch_stool";
const REDONE = "clay_mug";
const BROKEN = "cracked_bell";
const WARPED = "warped_dish";
const ICONS = [...WAITING, APPROVED, APPROVED_IN_A_CHAT, REDONE, WARPED];
const POSTERS = ["harbour_poster", "meadow_poster"];
const IN_A_CHAT = "owner, through session evening chat";
const REDO_NOTE = "Make the handle rounder";
const REASON = "The worker ran out of memory";
const CHECK_MESSAGE = "the outline touches the border";
const LIVE_UPDATE_MS = 15_000;

const ROWS = "document.querySelector('.rv-row')";
const DIALOG = "document.querySelector('dialog[open]')";
const row = (asset: string) => `.rv-row[data-asset="${asset}"]`;
const action = (name: string) => `[data-action="${name}"]`;
const listed = (name: string) => `/review?${new URLSearchParams({ list: "Final images", show: name })}`;

type Entry = { asset: string; stage: string; round: string; decision: string; comment: string; by: string; at: string };
type Group = { label: string; items: { asset: string }[]; decided: object[]; failed: object[] };

describe("Review counts from the store and lists what is decided and what failed", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let world: ReturnType<typeof makeWorld>;
  let dashboard: { server: ChildProcess; base: string };
  const page = (path: string) => `${dashboard.base}/p/demo${path}`;
  const text = (selector: string) =>
    browser.evaluate<string>(
      `document.querySelector(${JSON.stringify(selector)})?.textContent.replace(/\\s+/g, " ").trim() ?? ""`,
    );
  const texts = (selector: string) =>
    browser.evaluate<string[]>(
      `[...document.querySelectorAll(${JSON.stringify(selector)})].map((e) => e.textContent.replace(/\\s+/g, " ").trim())`,
    );
  const shown = async () => ({
    line: await text(".rv-counts"),
    lists: await texts(action("review-show")),
    progress: await browser.evaluate<string>(
      `(() => { const bar = document.querySelector(".rv-prog"); return bar.ariaValueNow + " of " + bar.ariaValueMax; })()`,
    ),
  });
  const inbox = async () => (await (await fetch(page("/api/inbox"))).json()) as { total: number; groups: Group[] };
  const entries = () =>
    (JSON.parse(readFileSync(join(world.store, "_pipeline", "reviews.json"), "utf8")) as { entries: Entry[] }).entries;
  const cancel = () =>
    browser.evaluate(`new Promise((answered) => {
      const dialog = ${DIALOG};
      dialog.addEventListener("close", () => setTimeout(answered));
      dialog.querySelector('button[value="cancel"]').click();
    })`);

  before(async () => {
    world = makeWorld();
    const picture = join(tempDir("review-lists-pictures"), "picture.png");
    writeFileSync(picture, markedPng(256, 256));
    const drawn = (name: string, more = {}) =>
      stage(name, { ...more, gate: "owner", params: { files: [], copies: { [`${name}.png`]: picture } } });
    const broken = { id: BROKEN, kind: "prop", params: { final: { fail: REASON } } };
    assert.equal(
      addBatch(world, batch(world, "icons-1", [...ICONS, broken], [drawn("final", { label: "Final images" })])).code,
      0,
    );
    assert.equal(addBatch(world, batch(world, "posters-1", POSTERS, [drawn("poster", { label: "Posters" })])).code, 0);
    cli(world, "run");
    const manifest = readManifestJson(world, WARPED);
    Object.assign(manifest.rounds.r1?.stages.final ?? {}, {
      state: "produced",
      checks: [{ name: "margin", value: 0, limit: 8, passed: false, message: CHECK_MESSAGE }],
    });
    writeFileSync(join(world.store, WARPED, "manifest.json"), JSON.stringify(manifest));
    const drawnAt = Date.now();
    const decided = (asset: string, order: number, more: object) => ({
      asset,
      stage: "final",
      decision: "approved" as const,
      outputs: readManifestJson(world, asset).rounds.r1?.stages.final?.outputs ?? {},
      at: new Date(drawnAt + order).toISOString(),
      ...more,
    });
    review(world, [
      decided(APPROVED, 1, {}),
      decided(APPROVED_IN_A_CHAT, 2, { by: IN_A_CHAT }),
      decided(REDONE, 3, { decision: "redo", comment: REDO_NOTE }),
    ]);
    const config = join(tempDir("dashboard-review-lists"), "dashboard.json");
    writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", name: "Demo", store: world.store }] }));
    dashboard = await startDashboard(["--config", config]);
    browser = await Browser.launch(chromium as string);
    await browser.viewport(DESKTOP);
  });

  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  test("the first line, the lists and the progress bar say what the store holds, in any browser", async () => {
    const stored = {
      line: "All: 3 decided, 5 waiting for you, 2 failed",
      lists: ["To decide 5", "Decided 3", "Failed 2"],
      progress: "3 of 10",
    };
    await browser.open(page("/review"), "document.querySelector('.rv-tile img')");
    assert.deepEqual(await shown(), stored);
    await browser.open(page("/review"), "document.querySelector('.rv-tile img')");
    assert.deepEqual(await shown(), stored, "after a reload");
    const second = await Browser.launch(chromium as string);
    try {
      await second.open(page("/review"), "document.querySelector('.rv-counts')");
      assert.equal(await second.evaluate("document.querySelector('.rv-counts').textContent"), stored.line);
    } finally {
      await second.close();
    }
    const [title, line] = await browser.evaluate<number[]>(
      "[document.querySelector('.topbar h1').getBoundingClientRect().bottom, document.querySelector('.rv-counts').getBoundingClientRect().top]",
    );
    assert.ok((line as number) >= (title as number), "the line is under the title");
  });

  test("the Review badge and the total count only what waits for the person", async () => {
    await browser.open(page(listed("decided")), ROWS);
    const waiting = WAITING.length + POSTERS.length;
    assert.equal(await text('#side [data-entry="Review"] .count'), String(waiting));
    assert.equal((await inbox()).total, waiting);
  });

  test("Decided shows each decision with its picture, who recorded it and its note, newest first", async () => {
    await browser.open(page("/review"), "document.querySelector('.rv-tile img')");
    await browser.clickAt(`${action("review-show")}[data-show="decided"]`);
    await browser.until(ROWS, "the decided images");
    assert.deepEqual(await texts(".rv-row h2"), [REDONE, APPROVED_IN_A_CHAT, APPROVED]);
    const year = String(new Date().getFullYear() % 100);
    assert.match(await text(`${row(APPROVED)} .rv-row-said`), new RegExp(`^Approved by owner · .*${year}`));
    assert.match(await text(row(APPROVED)), /final · round r1/);
    assert.match(await text(`${row(APPROVED_IN_A_CHAT)} .rv-row-said`), new RegExp(`^Approved by ${IN_A_CHAT} · `));
    assert.match(await text(row(REDONE)), new RegExp(`Redo by owner · .*${REDO_NOTE}.*waits for a run`));
    assert.doesNotMatch(await text(row(APPROVED)), /waits for a run/);
    await browser.until(
      "[...document.querySelectorAll('.rv-row img')].filter((i) => i.complete && i.naturalWidth > 0).length === 3",
      "a picture on every row",
    );
  });

  test("Failed names the image, its stage, its batch and the reason, with the next step that exists", async () => {
    await browser.open(page(listed("failed")), ROWS);
    assert.deepEqual((await texts(".rv-row h2")).sort(), [BROKEN, WARPED]);
    const broken = await text(row(BROKEN));
    for (const part of ["final", "icons-1", REASON]) assert.ok(broken.includes(part), `${part} in ${broken}`);
    assert.ok((await text(row(WARPED))).includes(CHECK_MESSAGE));
    assert.equal(
      await browser.evaluate(`document.querySelector('${row(WARPED)} a.btn').getAttribute("href")`),
      `/p/demo/assets?asset=${WARPED}`,
    );
    const jobs = started(world).length;
    await browser.evaluate(`(() => {
      window.realFetch = window.fetch;
      window.starts = [];
      window.fetch = (url, options) => {
        if (String(url).endsWith("/api/runs/start")) window.starts.push(options.body);
        return window.realFetch(url, options);
      };
    })()`);
    await browser.clickAt(`${row(BROKEN)} ${action("start-run")}`);
    await browser.until(DIALOG, "the confirmation of a run");
    await cancel();
    assert.deepEqual(await browser.evaluate("window.starts"), [JSON.stringify({ dry_run: true, batch: "icons-1" })]);
    assert.equal(started(world).length, jobs);
  });

  test("a failed image with no next step links to its run on Activity", async () => {
    await browser.open(page(listed("failed")), ROWS);
    await browser.evaluate(`(() => {
      const real = window.fetch;
      window.fetch = async (url, options) => {
        const answer = await real(url, options);
        if (!String(url).endsWith("/api/steps")) return answer;
        const report = await answer.json();
        report.batches = [];
        return new Response(JSON.stringify(report));
      };
    })()`);
    await browser.evaluate(`document.querySelector('${action("review-show")}[data-show="waiting"]').click()`);
    await browser.evaluate("document.querySelector('#side [data-entry=\"Assets\"]').click()");
    await browser.until("location.pathname.endsWith('/assets')", "Assets");
    await browser.evaluate("history.back()");
    await browser.until("document.querySelector('.rv-counts')", "Review again");
    await browser.evaluate(`document.querySelector('${action("review-show")}[data-show="failed"]').click()`);
    await browser.until(`document.querySelector('${row(BROKEN)} a[href*="/activity?run="]')`, "a link to Activity");
    assert.equal(await browser.evaluate(`document.querySelector('${row(BROKEN)} ${action("start-run")}')`), null);
  });

  test("on a phone the counts and the lists fit with no sideways scroll", async () => {
    for (const phone of PHONES) {
      await browser.viewport(phone);
      for (const name of ["waiting", "decided", "failed"]) {
        await browser.open(page(listed(name)), "document.querySelector('.rv-row, .rv-tile img')");
        const fit = await browser.evaluate<{ wide: number; cut: string[] }>(`(() => ({
          wide: document.documentElement.scrollWidth,
          cut: [...document.querySelectorAll('.rv-counts, .rv-lists, .rv-lists button, .rv-row, .rv-row *')]
            .filter((e) => { const r = e.getBoundingClientRect(); return r.right > innerWidth + 0.5 || r.left < 0 || e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== "inline"; })
            .map((e) => e.className || e.tagName),
        }))()`);
        assert.deepEqual(fit, { wide: phone.width, cut: [] }, `${name} on ${phone.name}`);
        assert.equal((await texts(action("review-show"))).length, 3);
      }
    }
    await browser.viewport(DESKTOP);
  });

  test("Ask for a redo on an approved image takes a note, confirms the cost and records a redo", async () => {
    await browser.open(page(listed("decided")), ROWS);
    assert.deepEqual(await texts(`.rv-row ${action("decided-redo")}`), ["Ask for a redo", "Ask for a redo"]);
    const before = entries().length;
    await browser.clickAt(`${row(APPROVED)} ${action("decided-redo")}`);
    await browser.until(`document.activeElement?.matches('${row(APPROVED)} textarea')`, "the note with the cursor");
    await browser.type("Draw a wider shade");
    await browser.clickAt(`${row(APPROVED)} ${action("decided-redo")}`);
    await browser.until(DIALOG, "the confirmation");
    assert.match(await text("dialog[open] [data-estimate]"), /local GPU · about .* · \$0\.00/);
    await cancel();
    assert.equal(entries().length, before, "nothing is written before the confirmation");
    await browser.clickAt(`${row(APPROVED)} ${action("decided-redo")}`);
    await browser.confirm("the redo");
    await browser.until(`/Redo by owner/.test(document.querySelector('${row(APPROVED)}')?.textContent)`, "the redo");
    assert.equal(entries().length, before + 1);
    const { asset, round, stage: at, decision, comment, by } = entries().at(-1) as Entry;
    assert.deepEqual(
      { asset, round, at, decision, comment, by },
      { asset: APPROVED, round: "r1", at: "final", decision: "redo", comment: "Draw a wider shade", by: "owner" },
    );
    assert.equal((await texts(".rv-row h2"))[0], APPROVED, "the newest decision is first");
  });

  test("a refused redo keeps the note and says why", async () => {
    await browser.open(page(listed("decided")), ROWS);
    await browser.evaluate(`(() => {
      const real = window.fetch;
      window.fetch = (url, options) => options?.method === "POST" && String(url).endsWith("/api/stage-reviews")
        ? Promise.resolve(new Response(JSON.stringify({ error: "the store is read-only" }), { status: 409 }))
        : real(url, options);
    })()`);
    await browser.clickAt(`${row(APPROVED_IN_A_CHAT)} ${action("decided-redo")}`);
    await browser.type("Shorter legs");
    await browser.clickAt(`${row(APPROVED_IN_A_CHAT)} ${action("decided-redo")}`);
    await browser.confirm("the redo");
    await browser.until("document.querySelector('.toast.error')", "the refusal");
    assert.match(await text(".toast.error"), /the store is read-only/);
    assert.equal(
      await browser.evaluate(`document.querySelector('${row(APPROVED_IN_A_CHAT)} textarea').value`),
      "Shorter legs",
    );
  });

  test("a redo that is refused late no longer says that it has no answer", async () => {
    await browser.open(page(listed("decided")), ROWS);
    await browser.evaluate(`(() => {
      const [real, later] = [window.fetch, window.setTimeout];
      window.setTimeout = (run, ms, ...more) => later(run, ms === 30000 ? 300 : ms, ...more);
      window.fetch = (url, options) => options?.method === "POST" && String(url).endsWith("/api/stage-reviews")
        ? new Promise((resolve) => {
            window.refuse = () => resolve(new Response(JSON.stringify({ error: "drawn again" }), { status: 409 }));
          })
        : real(url, options);
    })()`);
    const image = row(APPROVED_IN_A_CHAT);
    await browser.clickAt(`${image} ${action("decided-redo")}`);
    await browser.type("Shorter legs");
    await browser.clickAt(`${image} ${action("decided-redo")}`);
    await browser.confirm("the redo");
    await browser.until(`document.querySelector('${image} .unanswered')`, "the words beside the image");
    await browser.evaluate("window.refuse()");
    await browser.until(
      "/Not recorded: drawn again/.test(document.querySelector('.toasts').textContent)",
      "the refusal",
    );
    await browser.until(`!document.querySelector('${image} .unanswered')`, "the words gone");
    assert.equal(await browser.evaluate(`document.querySelector('${image} textarea').value`), "Shorter legs");
  });

  test("a redo whose connection broke stops only its own image, and is recorded once when tried again", async () => {
    await browser.open(page(listed("decided")), ROWS);
    const before = entries().length;
    await browser.evaluate(`(() => {
      const real = window.fetch;
      window.clicks = [];
      window.fetch = (url, options) => {
        if (options?.method !== "POST" || !String(url).endsWith("/api/stage-reviews")) return real(url, options);
        window.clicks.push(options.headers["Decision-Id"]);
        const answer = real(url, options);
        return window.clicks.length > 1 ? answer : answer.then(() => Promise.reject(new TypeError("offline")));
      };
    })()`);
    const image = row(APPROVED_IN_A_CHAT);
    await browser.clickAt(`${image} ${action("decided-redo")}`);
    await browser.type("Shorter legs");
    await browser.clickAt(`${image} ${action("decided-redo")}`);
    await browser.confirm("the redo");
    await browser.until(`document.querySelector('${image} .unanswered')`, "the words beside the image");
    await browser.clickAt(`${image} textarea`);
    await browser.type(" and a round seat");
    await browser.clickAt(`${action("review-show")}[data-show="waiting"]`);
    await browser.until("document.querySelector('.rv-tile img')", "the images that wait");
    await browser.clickAt(`.rv-tile[data-asset="${WAITING[0]}"]`);
    await browser.key("a");
    await browser.until("document.querySelector('[data-held]')", "the approval of another image");
    await browser.evaluate("document.querySelector('[data-held] button').click()");
    await browser.clickAt(`${action("review-show")}[data-show="decided"]`);
    await browser.until(`document.querySelector('${image} .unanswered')`, "the words again");
    await browser.clickAt(`${image} ${action("send-again")}`);
    await browser.until("/and was not sent/.test(document.querySelector('.toasts').textContent)", "the added words");
    assert.match(
      await browser.evaluate<string>("document.querySelector('.toasts').textContent"),
      /Shorter legs and a round seat/,
    );
    assert.equal(entries().length, before + 1);
    assert.equal(entries().at(-1)?.comment, "Shorter legs");
    assert.equal(await browser.evaluate("window.clicks.length === 2 && new Set(window.clicks).size"), 1);
  });

  test("the counts move when a decision is written, here and in another browser", async () => {
    await browser.open(page("/review"), "document.querySelector('.rv-tile img')");
    await browser.clickAt(`.rv-tile[data-asset="${WAITING[0]}"]`);
    await browser.key("a");
    await browser.until("document.querySelector('[data-held]')", "the hold");
    assert.equal(await text(".rv-counts"), "All: 3 decided, 4 waiting for you, 2 failed");
    await browser.decisionWritten();
    await browser.until("document.querySelector('.rv-counts').textContent.includes('4 decided')", "the counts");
    assert.deepEqual(await shown(), {
      line: "All: 4 decided, 4 waiting for you, 2 failed",
      lists: ["To decide 4", "Decided 4", "Failed 2"],
      progress: "4 of 10",
    });
    const answer = await fetch(page("/api/stage-reviews"), {
      method: "POST",
      headers: { "content-type": "application/json", origin: dashboard.base },
      body: JSON.stringify({ asset: WAITING[1], round: "r1", stage: "final", decision: "approved" }),
    });
    assert.equal(answer.status, 200);
    await browser.until(
      "document.querySelector('.rv-counts').textContent.includes('5 decided')",
      "a decision made elsewhere",
      LIVE_UPDATE_MS,
    );
  });

  test("a link to a decided image leads to the list that holds it", async () => {
    await browser.open(page(`/review?asset=${REDONE}`), "document.querySelector('.inbox-missing a[href*=\"show=\"]')");
    await browser.clickAt('.inbox-missing a[href*="show="]');
    await browser.until(`document.querySelector('${row(REDONE)}')`, "its row in Decided");
  });

  test("a list with nothing in it says so in one sentence", async () => {
    await browser.open(
      page(`/review?${new URLSearchParams({ list: "Posters", show: "decided" })}`),
      "document.querySelector('.rv-nothing')",
    );
    assert.deepEqual(await texts(action("review-show")), ["To decide 2", "Decided 0", "Failed 0"]);
    assert.equal(await text(".rv-nothing"), "No image of Posters is decided yet.");
    await browser.clickAt(`${action("review-show")}[data-show="failed"]`);
    await browser.until("/failed/.test(document.querySelector('.rv-nothing')?.textContent)", "the failed list");
    assert.equal(await text(".rv-nothing"), "No image of Posters failed.");
  });

  test("a stage with every image decided keeps its counts and says that nothing waits", async () => {
    for (const asset of [WAITING[2], ...POSTERS])
      await fetch(page("/api/stage-reviews"), {
        method: "POST",
        headers: { "content-type": "application/json", origin: dashboard.base },
        body: JSON.stringify({
          asset,
          round: "r1",
          stage: POSTERS.includes(asset as string) ? "poster" : "final",
          decision: "approved",
        }),
      });
    await browser.open(page("/review"), "document.querySelector('.empty-state')");
    assert.equal(await text(".rv-counts"), "All: 8 decided, 0 waiting for you, 2 failed");
    await browser.until(`!document.querySelector('#side [data-entry="Review"] .count')?.textContent`, "no badge");
    await browser.open(
      page(`/review?${new URLSearchParams({ list: "Posters", show: "waiting" })}`),
      "document.querySelector('.rv-nothing')",
    );
    await browser.until("document.querySelector('.rv-counts').textContent.startsWith('Posters')", "the posters");
    assert.equal(await text(".rv-counts"), "Posters: 2 decided, 0 waiting for you, 0 failed");
    assert.equal(await text(".rv-nothing"), "Nothing waits for you in Posters.");
  });

  test("the answer stays small for 450 decided images", async () => {
    const [group] = (await inbox()).groups;
    const bytes = JSON.stringify(group?.decided[0]).length;
    assert.ok(bytes * 450 < 200_000, `${bytes} bytes for one image`);
  });
});
