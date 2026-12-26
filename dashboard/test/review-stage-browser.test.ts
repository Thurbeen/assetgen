import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { addBatch, batch, cli, makeWorld, stage, tempDir } from "../../core/test/runner/support.ts";
import { Browser, findChromium, markedPng, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const DESKTOP = VIEWPORTS.find((v) => v.name === "desktop") as Viewport;
const PHONE = VIEWPORTS.find((v) => v.name === "phone-360") as Viewport;
const WAITING = Array.from({ length: 60 }, (_, i) => `widget_${String(i + 1).padStart(2, "0")}`);
const LATER = ["kettle", "ladder"];
const VIEWS = ["front", "back", "left", "right"];
const GESTURE_GAP_MS = 400;

const CORAL = `(() => {
  const visible = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 1 && r.height > 1 && s.visibility !== "hidden" && s.display !== "none"; };
  const probe = document.createElement("i");
  probe.style.color = "var(--coral)";
  document.body.append(probe);
  const tone = getComputedStyle(probe).color;
  probe.remove();
  const ownText = (e) => [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
  const wears = (e) => { const s = getComputedStyle(e); return s.backgroundColor === tone || (s.color === tone && ownText(e)) || (s.borderTopColor === tone && parseFloat(s.borderTopWidth) > 0); };
  const coral = [...document.querySelectorAll("body *")].filter(visible).filter(wears);
  return coral.filter((e) => !coral.some((outer) => outer !== e && outer.contains(e))).map((e) => e.dataset.action ?? e.tagName);
})()`;

const SHOWN = `(document.querySelector('.rv-stage img')?.getAttribute('src') ?? '').split("?v=")[0]`;

describe("Review shows one decision at a time on a lit stage", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let world: ReturnType<typeof makeWorld>;
  let drawn: (name: string) => ReturnType<typeof stage>;
  let dashboard: { server: ChildProcess; base: string };
  const page = (path: string) => `${dashboard.base}/p/demo${path}`;
  const inbox = async () =>
    (await (await fetch(page("/api/inbox"))).json()) as { total: number; groups: { items: { asset: string }[] }[] };
  before(async () => {
    world = makeWorld();
    const pictures = tempDir("review-stage-pictures");
    const copies = Object.fromEntries(
      VIEWS.map((view, i) => {
        const file = join(pictures, `${view}.png`);
        writeFileSync(file, markedPng(48 + i * 8, 48 + i * 8));
        return [`${view}.png`, file];
      }),
    );
    drawn = (name: string) => stage(name, { gate: "owner", params: { files: [], copies } });
    assert.equal(addBatch(world, batch(world, "drafts", WAITING, [drawn("concept")])).code, 0);
    assert.equal(addBatch(world, batch(world, "late", LATER, [drawn("shape")])).code, 0);
    assert.equal(cli(world, "run").code, 0);
    const config = join(tempDir("dashboard-review-stage"), "dashboard.json");
    writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", name: "Demo", store: world.store }] }));
    dashboard = await startDashboard(["--config", config]);
    browser = await Browser.launch(chromium as string);
    await browser.open(page("/review?list=Concept"), "document.querySelector('[data-mode=one]')");
    await browser.evaluate("document.querySelector('[data-mode=one]').click()");
  });

  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  test("at 1440x900 the first gate lists every item with its picture and the stage takes a third of the screen", async () => {
    await browser.viewport(DESKTOP);
    await browser.open(page("/review?list=Concept"), "document.querySelector('.rv-stage img')?.complete");
    await browser.until(
      `[...document.querySelectorAll('.inbox-item img')].filter((i) => i.getBoundingClientRect().left < innerWidth).every((i) => i.complete && i.naturalWidth > 0)`,
      "every queue picture in view loads",
    );
    const shown = await browser.evaluate<{ items: number; pictured: number; gates: string[]; pressed: string }>(`({
      items: document.querySelectorAll('.inbox-item').length,
      pictured: document.querySelectorAll('.inbox-item img').length,
      gates: [...document.querySelectorAll('[data-gate-tab]')].map((b) => b.textContent.trim()),
      pressed: document.querySelector('[data-gate-tab][aria-pressed="true"]')?.textContent.trim() ?? "",
    })`);
    assert.equal(shown.items, WAITING.length);
    assert.equal(shown.pictured, WAITING.length);
    assert.equal(shown.gates.length, 2, JSON.stringify(shown.gates));
    assert.match(shown.pressed, /60$/);
    const area = await browser.evaluate<number>(
      `(() => { const r = document.querySelector('.rv-stage').getBoundingClientRect(); return r.width * r.height; })()`,
    );
    assert.ok(area >= (DESKTOP.width * DESKTOP.height) / 3, `the stage covers ${area}px²`);
    assert.equal(await browser.evaluate<number>("document.querySelectorAll('.rv-others img').length"), 3);
  });

  test("Approve is the one coral control, with Redo beside it", async () => {
    await browser.viewport(DESKTOP);
    await browser.open(page("/review?list=Concept"), "document.querySelector('.rv-stage img')");
    assert.deepEqual(await browser.evaluate<string[]>(CORAL), ["step-approve"]);
    const pair = await browser.evaluate<string[]>(
      `[...document.querySelector('[data-action=step-approve]').parentElement.querySelectorAll('[data-action]')].map((b) => b.dataset.action)`,
    );
    assert.ok(pair.includes("step-redo"), JSON.stringify(pair));
  });

  test("the arrows move along the queue and A approves with a stamp", async () => {
    await browser.viewport(DESKTOP);
    await browser.open(page("/review?list=Concept"), "document.querySelector('.inbox-detail h2')");
    const name = () => browser.evaluate<string>("document.querySelector('.inbox-detail h2').textContent");
    const first = await name();
    await browser.key("ArrowRight");
    await browser.until(`document.querySelector('.inbox-detail h2').textContent !== ${JSON.stringify(first)}`, "next");
    const second = await name();
    await browser.key("ArrowLeft");
    await browser.until(`document.querySelector('.inbox-detail h2').textContent === ${JSON.stringify(first)}`, "back");
    await browser.key("ArrowRight");
    await browser.until(
      `document.querySelector('.inbox-detail h2').textContent === ${JSON.stringify(second)}`,
      "again",
    );
    await browser.key("a");
    await browser.until("document.querySelector('.rv-stamp')", "the stamp");
    await browser.until(
      `document.querySelector('.inbox-detail h2') && !document.querySelector('.inbox-item[data-asset=${JSON.stringify(second)}]') && document.querySelectorAll('.inbox-item').length === ${WAITING.length - 1}`,
      "it leaves and the next decision shows",
    );
    const next = await name();
    assert.notEqual(next, second);
    assert.ok(WAITING.includes(next), next);
    await browser.decisionWritten();
    const after = await inbox();
    assert.equal(after.total, WAITING.length + LATER.length - 1);
    assert.ok(!after.groups.flatMap((g) => g.items).some((i) => i.asset === second));
  });

  test("R opens the redo note, and a redo moves on to the next decision of the gate", async () => {
    await browser.viewport(DESKTOP);
    await browser.open(page("/review?list=Concept"), "document.querySelector('.inbox-detail h2')");
    const name = () => browser.evaluate<string>("document.querySelector('.inbox-detail h2').textContent");
    await browser.key("ArrowRight");
    await browser.until("new URLSearchParams(location.search).has('asset')", "a move along the queue");
    const redone = await name();
    await browser.key("r");
    await browser.until("document.activeElement?.matches('.inbox-detail textarea')", "the redo note");
    await browser.type("Make the handle longer");
    await browser.evaluate("document.querySelector('.inbox-detail [data-action=step-redo]').click()");
    await browser.confirm("the redo");
    await browser.until(
      `document.querySelector('.inbox-detail h2') && document.querySelector('.inbox-detail h2').textContent !== ${JSON.stringify(redone)}`,
      "the next decision",
    );
    assert.ok(WAITING.includes(await name()));
    await browser.decisionWritten();
    assert.ok(!(await inbox()).groups.flatMap((g) => g.items).some((i) => i.asset === redone));
  });

  test("at 360 wide Approve is on the first screen and the other views are a swipe or a dot away", async () => {
    await browser.viewport(PHONE);
    await browser.open(page("/review?list=Concept"), "document.querySelector('.rv-stage img')");
    const approve = await browser.evaluate<{ top: number; bottom: number; hit: boolean }>(`(() => {
      const b = document.querySelector('[data-action=step-approve]');
      const r = b.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, hit: b.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)) };
    })()`);
    assert.ok(approve.top >= 0 && approve.bottom <= PHONE.height && approve.hit, JSON.stringify(approve));
    assert.equal(await browser.evaluate<number>("document.querySelectorAll('.rv-dots button').length"), 4);
    assert.match(await browser.evaluate<string>(SHOWN), /front\.png$/);
    const pause = () => new Promise((settled) => setTimeout(settled, GESTURE_GAP_MS));
    await browser.tap(".rv-dots button:nth-child(2)");
    await browser.until(`(${SHOWN}).endsWith("back.png")`, "the back view by its dot");
    await pause();
    await browser.tap(".rv-dots button:nth-child(3)");
    await browser.until(`(${SHOWN}).endsWith("left.png")`, "the left view by its dot");
    const box = await browser.evaluate<{ x: number; y: number; w: number }>(
      `(() => { const r = document.querySelector('.rv-stage').getBoundingClientRect(); return { x: r.left, y: r.top + r.height / 2, w: r.width }; })()`,
    );
    const swipeLeft = async () => {
      await pause();
      await browser.drag({ x: box.x + box.w * 0.8, y: box.y }, { x: box.x + box.w * 0.2, y: box.y });
    };
    await swipeLeft();
    await browser.until(`(${SHOWN}).endsWith("right.png")`, "the right view by a swipe");
    await swipeLeft();
    await browser.until(`(${SHOWN}).endsWith("front.png")`, "round again to the front");
  });

  test("the decision has its own row under the box that says what runs next, Approve first", async () => {
    await browser.viewport(DESKTOP);
    await browser.open(
      page("/review?list=Concept"),
      "document.querySelector('.inbox-detail [data-action=step-approve]')",
    );
    const shown = await browser.evaluate<{
      inNext: number;
      row: string[];
      approveFirst: boolean;
      nextAbove: boolean;
    }>(`(() => {
      const approve = document.querySelector('[data-action=step-approve]').getBoundingClientRect();
      const redo = document.querySelector('[data-action=step-redo]').getBoundingClientRect();
      return {
        inNext: document.querySelectorAll('.inbox-next [data-action]').length,
        row: [...(document.querySelector('[data-action=step-approve]').closest('.rv-decide')?.querySelectorAll('[data-action]') ?? [])].map((b) => b.dataset.action),
        approveFirst: approve.top < redo.top,
        nextAbove: document.querySelector('.inbox-next').getBoundingClientRect().bottom <= approve.top,
      };
    })()`);
    assert.equal(shown.inNext, 0);
    assert.deepEqual(shown.row.toSorted(), ["step-approve", "step-redo"]);
    assert.ok(shown.approveFirst && shown.nextAbove, JSON.stringify(shown));
  });

  test("a progress bar counts the gate's decided items out of its total and moves when a decision is written", async () => {
    await browser.viewport(DESKTOP);
    await browser.open(page("/review?list=Concept"), "document.querySelector('.inbox-detail h2')");
    const progress = () =>
      browser.evaluate<{ now: string; max: string; label: string }>(`(() => {
        const bar = document.querySelector('.rv-prog[role=progressbar]');
        return { now: bar?.getAttribute('aria-valuenow') ?? '', max: bar?.getAttribute('aria-valuemax') ?? '', label: bar?.getAttribute('aria-label') ?? '' };
      })()`);
    const waiting = await browser.evaluate<string>(
      `document.querySelector('[data-gate-tab][aria-pressed="true"] em').textContent`,
    );
    const total = String(WAITING.length);
    const decided = WAITING.length - Number(waiting);
    assert.deepEqual(await progress(), { now: `${decided}`, max: total, label: `${decided} of ${total} decided` });
    await browser.key("a");
    await browser.decisionWritten();
    await browser.until(
      `document.querySelector('.rv-prog')?.getAttribute('aria-valuenow') === '${decided + 1}'`,
      "one more decided",
    );
    assert.deepEqual(await progress(), {
      now: `${decided + 1}`,
      max: total,
      label: `${decided + 1} of ${total} decided`,
    });
  });

  test("Tab from the redo note reaches Approve before Redo", async () => {
    await browser.viewport(DESKTOP);
    await browser.open(page("/review?list=Concept"), "document.querySelector('.inbox-detail textarea')");
    await browser.evaluate("document.querySelector('.inbox-detail textarea').focus()");
    const focused = () =>
      browser.evaluate<string>("document.activeElement?.dataset.action ?? document.activeElement?.tagName");
    await browser.key("Tab");
    assert.equal(await focused(), "step-approve");
    await browser.key("Tab");
    assert.equal(await focused(), "step-redo");
  });

  test("a gate that empties keeps its decided images in its progress when a new batch reaches it", async () => {
    await browser.viewport(DESKTOP);
    await browser.open(
      page(`/review?asset=${LATER[0]}`),
      "document.querySelector('.inbox-detail [data-action=step-approve]')",
    );
    for (const asset of LATER) {
      await browser.until(
        `document.querySelector('.inbox-detail h2')?.textContent === ${JSON.stringify(asset)} && document.querySelector('.inbox-detail [data-action=step-approve]')`,
        `${asset} to show`,
      );
      await browser.key("a");
      await browser.until(
        `document.querySelector('.inbox-detail h2')?.textContent !== ${JSON.stringify(asset)}`,
        `${asset} decided`,
      );
    }
    await browser.decisionWritten();
    const fresh = ["mug", "jar", "pan"];
    assert.equal(addBatch(world, batch(world, "fresh", fresh, [drawn("shape")])).code, 0);
    assert.equal(cli(world, "run").code, 0);
    await browser.until(
      `[...document.querySelectorAll('[data-gate-tab]')].some((b) => b.querySelector('em')?.textContent === '3')`,
      "the new batch reaches its gate",
    );
    await browser.evaluate(
      `[...document.querySelectorAll('[data-gate-tab]')].find((b) => b.querySelector('em')?.textContent === '3').click()`,
    );
    await browser.until(
      `${JSON.stringify(fresh)}.includes(document.querySelector('.inbox-detail h2')?.textContent)`,
      "the new batch",
    );
    assert.equal(
      await browser.evaluate<string>("document.querySelector('.rv-prog').getAttribute('aria-label')"),
      `${LATER.length} of ${LATER.length + fresh.length} decided`,
    );
  });

  test("at 360 wide the film strip shows on the first screen over the decision, with the agent doors left to the desktop", async () => {
    await browser.viewport(PHONE);
    await browser.open(page(`/review?asset=${WAITING.at(-1)}`), "document.querySelector('.rv-film .inbox-item img')");
    const film = await browser.evaluate<{
      bottom: number;
      hit: boolean;
      overDecision: boolean;
      doors: boolean;
      progress: boolean;
    }>(`(() => {
      const current = document.querySelector('.rv-film .inbox-item[aria-pressed="true"]');
      const r = current.getBoundingClientRect();
      const approve = document.querySelector('[data-action=step-approve]').getBoundingClientRect();
      const visible = (e) => Boolean(e) && e.getBoundingClientRect().height > 0;
      return {
        bottom: r.bottom,
        hit: current.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)),
        overDecision: r.bottom <= approve.top,
        doors: visible(document.querySelector('.inbox-detail .agents-fold')),
        progress: visible(document.querySelector('.rv-prog')),
      };
    })()`);
    assert.ok(film.bottom <= PHONE.height && film.hit && film.overDecision, JSON.stringify(film));
    assert.equal(film.doors, false);
    assert.equal(film.progress, true);
    await browser.tap(".inbox-detail [data-action=step-redo]");
    await browser.until(
      "document.activeElement?.matches('.inbox-detail textarea') && document.activeElement.getBoundingClientRect().height > 40",
      "a redo with no note opens the note",
    );
  });
});
