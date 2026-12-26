import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { addBatch, batch, cli, makeWorld, stage, tempDir, type World } from "../../core/test/runner/support.ts";
import { Browser, findChromium, markedPng, VIEWPORTS, type Viewport } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";
import { standInBlender } from "./model-store.ts";

const chromium = findChromium();
const DESKTOP = VIEWPORTS.find(({ name }) => name === "desktop") as Viewport;
const ASSETS = Array.from({ length: 36 }, (_, i) => `tin_cup_${String(i + 1).padStart(2, "0")}`);
const MODELS = Array.from({ length: 6 }, (_, i) => `oak_stool_0${i + 1}`);
const NOT_SHOWN = /was drawn again since it was shown/;

type Manifest = { rounds: Record<string, { stages: Record<string, { outputs: Record<string, string> }> }> };

describe("a decision counts only for the files that were on screen", () => {
  const blender = standInBlender();
  let world: World;
  let models: World;
  let dashboard: { server: ChildProcess; base: string };
  const unused = [...ASSETS];
  const nextAsset = () => unused.pop() as string;
  let size = 64;

  const storeOf = (asset: string) => (MODELS.includes(asset) ? models : world).store;
  const manifestOf = (asset: string) => join(storeOf(asset), asset, "manifest.json");
  const outputsOf = (asset: string) =>
    (JSON.parse(readFileSync(manifestOf(asset), "utf8")) as Manifest).rounds.r1?.stages.final?.outputs ?? {};
  const seenOf = (asset: string) => Object.values(outputsOf(asset)).map((sha) => sha.slice(0, 12));
  const decided = () => {
    const file = join(world.store, "_pipeline", "reviews.json");
    const { entries } = existsSync(file)
      ? (JSON.parse(readFileSync(file, "utf8")) as { entries: { asset: string }[] })
      : { entries: [] };
    return entries.map(({ asset }) => asset);
  };
  const drawAgainInPlace = (asset: string) => {
    const manifest = JSON.parse(readFileSync(manifestOf(asset), "utf8")) as Manifest;
    const outputs = manifest.rounds.r1?.stages.final?.outputs ?? {};
    size += 8;
    for (const file of Object.keys(outputs)) {
      writeFileSync(join(storeOf(asset), asset, file), markedPng(size, size));
      outputs[file] = createHash("sha256").update(markedPng(size, size)).digest("hex");
    }
    writeFileSync(manifestOf(asset), JSON.stringify(manifest));
  };
  const send = async (path: string, body: object, project = "demo") => {
    const answer = await fetch(`${dashboard.base}/p/${project}/api/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: dashboard.base },
      body: JSON.stringify(body),
    });
    return { status: answer.status, body: (await answer.json()) as { error?: string; failed?: { error: string }[] } };
  };

  before(async () => {
    world = makeWorld();
    const picture = join(tempDir("shown-pictures"), "cup.png");
    writeFileSync(picture, markedPng(size, size));
    const final = stage("final", { gate: "owner", params: { files: [], copies: { "final.png": picture } } });
    assert.equal(addBatch(world, batch(world, "cups", ASSETS, [final])).code, 0);
    assert.equal(cli(world, "run").code, 0);
    models = makeWorld();
    const mesh = join(tempDir("shown-models"), "mesh.glb");
    writeFileSync(mesh, "a model");
    const modelled = stage("final", {
      gate: "owner",
      params: { files: [], copies: { "mesh.glb": mesh, "still.png": picture } },
    });
    assert.equal(addBatch(models, batch(models, "stools", MODELS, [modelled])).code, 0);
    assert.equal(cli(models, "run").code, 0);
    const config = join(tempDir("dashboard-shown"), "dashboard.json");
    const projects = [
      { id: "demo", name: "Demo", store: world.store },
      { id: "models", name: "Models", store: models.store },
    ];
    writeFileSync(config, JSON.stringify({ projects }));
    dashboard = await startDashboard(["--config", config], { env: { ...world.env, ...blender.env } });
  });

  after(() => dashboard?.server.kill());

  for (const decision of ["approved", "redo"])
    test(`${decision} is refused for a picture drawn again in the same round, and recorded for the shown one`, async () => {
      const asset = nextAsset();
      const request = { asset, round: "r1", stage: "final", decision, comment: "thicker handle" };
      const seen = seenOf(asset);
      drawAgainInPlace(asset);
      const refused = await send("stage-reviews", { ...request, seen });
      assert.equal(refused.status, 409);
      assert.match(refused.body.error ?? "", NOT_SHOWN);
      assert.ok(!decided().includes(asset));
      assert.equal((await send("stage-reviews", { ...request, seen: seenOf(asset) })).status, 200);
      assert.ok(decided().includes(asset));
    });

  test("a bulk approval records the shown pictures and names the one drawn again", async () => {
    const [kept, redrawn] = [nextAsset(), nextAsset()];
    const seen = { [kept]: seenOf(kept), [redrawn]: seenOf(redrawn) };
    drawAgainInPlace(redrawn);
    const { body } = await send("stage-reviews/bulk", {
      groups: [{ decision: "approved", round: "r1", stage: "final", assets: [kept, redrawn], seen }],
      comment: "",
    });
    assert.equal(body.failed?.length, 1);
    assert.match(body.failed[0]?.error ?? "", NOT_SHOWN);
    assert.ok(decided().includes(kept));
    assert.ok(!decided().includes(redrawn));
  });

  describe("on the Review page", {
    skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
  }, () => {
    let browser: Browser;
    const SHOWN = "document.querySelector('.inbox-detail h2')?.textContent ?? ''";
    const HEARS_NOTHING =
      "window.EventSource = class extends EventTarget { close() {} }; window.setInterval = () => 0;";

    before(async () => {
      browser = await Browser.launch(chromium as string);
      await browser.viewport(DESKTOP);
      await browser.send("Page.addScriptToEvaluateOnNewDocument", { source: HEARS_NOTHING });
    });

    after(() => browser?.close());

    const open = async (view: "one" | "grid", ready: string) => {
      const page = `${dashboard.base}/p/demo/review`;
      await browser.open(page, "document.querySelector('.rv-stage img, .rv-tile img')");
      await browser.evaluate(`localStorage.setItem("review-mode:demo", "${view}")`);
      await browser.open(page, ready);
    };

    test("Approve is not recorded for a picture drawn again unseen, and the new picture is then shown", async () => {
      await open("one", "document.querySelector('.rv-stage img')?.complete");
      const asset = await browser.evaluate<string>(SHOWN);
      const picture = `document.querySelector('.inbox-item[data-asset="${asset}"] img')?.getAttribute('src')`;
      const before = await browser.evaluate<string>(picture);
      drawAgainInPlace(asset);
      await browser.key("a");
      await browser.until("document.querySelector('.rv-stamp')", "the stamp");
      await browser.evaluate("window.dispatchEvent(new Event('pagehide'))");
      await browser.until(
        "/not recorded: .*drawn again/.test(document.querySelector('.toast.error')?.textContent)",
        "the refusal",
      );
      assert.ok(!decided().includes(asset));
      await browser.until(
        `(${picture} ?? ${JSON.stringify(before)}) !== ${JSON.stringify(before)}`,
        "the new picture in the list",
      );
    });

    test("a decision that finds another one being recorded says so, and Try again records it once", async () => {
      await open("one", "document.querySelector('.rv-stage img')?.complete");
      const asset = await browser.evaluate<string>(SHOWN);
      const again = "document.querySelector('.toast.error button')";
      const POSTS_ANSWERED =
        "performance.getEntriesByType('resource').filter(({ name }) => name.endsWith('/stage-reviews/bulk')).length";
      const timesDecided = () => decided().filter((name) => name === asset).length;
      const lock = new DatabaseSync(join(world.store, "_pipeline", ".reviews.lock"));
      lock.exec("BEGIN EXCLUSIVE");
      await browser.key("a");
      await browser.until("document.querySelector('.rv-stamp')", "the stamp");
      await browser.evaluate("window.dispatchEvent(new Event('pagehide'))");
      await browser.until(again, "the message");
      const said = await browser.evaluate<string>("document.querySelector('.toast.error').textContent");
      lock.close();
      assert.match(said, /Another decision is being recorded.*not recorded yet.*Try again/s);
      assert.equal(timesDecided(), 0);
      await browser.evaluate(`${again}.click()`);
      await browser.until(`${POSTS_ANSWERED} === 2`, "the answer");
      assert.equal(timesDecided(), 1);
    });

    describe("while an agent approves a list from the chat", () => {
      const APPROVE = "document.querySelector('[data-action=step-approve]')";
      const INBOX_READS =
        "performance.getEntriesByType('resource').filter(({ name }) => name.endsWith('/api/inbox')).length";
      const ERROR = "document.querySelector('.toast.error')?.textContent ?? ''";
      let live: Browser;

      before(async () => {
        live = await Browser.launch(chromium as string);
        await live.viewport(DESKTOP);
      });
      after(() => live?.close());

      const approvedFromTheChat = async (asset: string) => {
        const reads = await live.evaluate<number>(INBOX_READS);
        const request = { round: "r1", stage: "final", decision: "approved", comment: "" };
        assert.equal((await send("stage-reviews", { ...request, asset })).status, 200);
        await live.until(`${INBOX_READS} > ${reads}`, "the page to read the list again");
        await sleep(300);
      };
      const openOne = async () => {
        const page = `${dashboard.base}/p/demo/review`;
        await live.open(page, "document.querySelector('.rv-stage img, .rv-tile img')");
        await live.evaluate(`localStorage.setItem("review-mode:demo", "one")`);
        await live.open(page, `document.querySelector('.rv-stage img')?.complete && ${APPROVE}`);
        await sleep(500);
        return live.evaluate<string>(SHOWN);
      };
      const pressApprove = async () => {
        const point = await live.evaluate<{ x: number; y: number }>(
          `(() => { const box = ${APPROVE}.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()`,
        );
        const mouse = (type: string) =>
          live.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
        await mouse("mousePressed");
        return () => mouse("mouseReleased");
      };
      const nothingMoreIsRecorded = async (before: string[]) => {
        await live.evaluate("window.dispatchEvent(new Event('pagehide'))");
        await sleep(500);
        assert.deepEqual(decided(), before);
      };

      for (const [how, decide] of [
        ["the released click", async (release: () => Promise<unknown>) => void (await release())],
        ["the A key", async () => live.key("a")],
      ] as const)
        test(`${how} on Approve approves no other picture`, async () => {
          const shown = await openOne();
          const release = await pressApprove();
          await approvedFromTheChat(shown);
          const before = decided();
          assert.equal(await live.evaluate(SHOWN), shown, "the decided picture is still on screen");
          await decide(release);
          await live.until(`${ERROR}.includes("moved on from ${shown}.")`, "the refusal");
          await nothingMoreIsRecorded(before);
          await live.evaluate("window.dispatchEvent(new Event('blur'))");
        });

      test("Approve on an asset the address names says that nothing was recorded", async () => {
        const first = await openOne();
        await live.key("ArrowRight");
        await live.until(
          `(${SHOWN}) !== ${JSON.stringify(first)} && location.search.includes("asset=")`,
          "the next asset",
        );
        const shown = await live.evaluate<string>(SHOWN);
        const release = await pressApprove();
        await approvedFromTheChat(shown);
        const before = decided();
        await release();
        await live.until(`${ERROR}.includes("moved on from ${shown}.")`, "the refusal");
        await nothingMoreIsRecorded(before);
      });

      test("a redo confirmed after its picture was drawn again is refused", async () => {
        const shown = await openOne();
        const other = await live.evaluate<string>("[...document.querySelectorAll('.inbox-item')].at(-1).dataset.asset");
        await live.evaluate(
          "(() => { const note = document.querySelector('.step-actions textarea'); note.value = 'a wider base'; note.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('[data-action=step-redo]').click(); })()",
        );
        await live.until("document.querySelector('dialog[open] .approve')", "the estimate");
        drawAgainInPlace(shown);
        await approvedFromTheChat(other);
        const before = decided();
        await live.evaluate("document.querySelector('dialog[open] .approve').click()");
        await live.until("document.querySelector('[data-held]')", "the redo to be held");
        await live.evaluate("window.dispatchEvent(new Event('pagehide'))");
        await live.until(`/not recorded: .*drawn again/.test(${ERROR})`, "the refusal");
        assert.deepEqual(decided(), before);
      });

      const openGrid = async () => {
        await openOne();
        await live.evaluate("document.querySelector('[data-mode=grid]').click()");
        await live.until("document.querySelectorAll('.rv-tile').length > 2", "the grid");
        return live.evaluate<string[]>("[...document.querySelectorAll('.rv-tile')].map((tile) => tile.dataset.asset)");
      };
      const tileOf = (asset: string) => `document.querySelector('.rv-tile[data-asset="${asset}"]')`;
      const isSelected = (asset: string) => live.evaluate(`${tileOf(asset)}.getAttribute("aria-pressed") === "true"`);

      test("the grid shows a picture drawn again, no longer selects it, and keeps the focus on it", async () => {
        const [redrawn = "", other = ""] = await openGrid();
        const picture = `${tileOf(redrawn)}.querySelector('img').getAttribute('src')`;
        await live.evaluate(`${tileOf(redrawn)}.click(); ${tileOf(redrawn)}.focus()`);
        const before = await live.evaluate<string>(picture);
        drawAgainInPlace(redrawn);
        await approvedFromTheChat(other);
        await live.until(`${picture} !== ${JSON.stringify(before)}`, "the new picture on its tile");
        assert.equal(await isSelected(redrawn), false);
        assert.equal(await live.evaluate("document.activeElement.dataset.asset"), redrawn);
      });

      const filesShownBy = (item: string) => `new URL(${item}.querySelector('img').src).searchParams.get('v')`;
      const openModels = async (view: "one" | "grid", ready: string) => {
        const page = `${dashboard.base}/p/models/review`;
        await live.open(page, "document.querySelector('.rv-stage, .rv-tile')");
        await live.evaluate(`localStorage.setItem("review-mode:models", "${view}")`);
        await live.open(page, ready);
      };
      const approvedModel = async (asset: string) => {
        const request = { asset, round: "r1", stage: "final", decision: "approved", comment: "" };
        assert.equal((await send("stage-reviews", request, "models")).status, 200);
      };

      for (const [view, itemOf] of [
        ["grid", tileOf],
        ["one", (asset: string) => `document.querySelector('.inbox-item[data-asset="${asset}"]')`],
      ] as const)
        test(`the new render of a model drawn again is shown, view: ${view}`, async () => {
          const [redrawn = "", other = ""] = view === "grid" ? MODELS : MODELS.slice(2);
          const picture = filesShownBy(itemOf(redrawn));
          await openModels(view, `${itemOf(redrawn)}?.querySelector('img')`);
          const before = await live.evaluate<string>(picture);
          assert.ok(before, "the picture names the files a decision counts for");
          assert.match(
            await live.evaluate<string>(`${itemOf(redrawn)}.querySelector('img').src`),
            /mesh\.glb/,
            "the preview all models have, not the still that came with this one",
          );
          if (view === "grid") await live.evaluate(`${tileOf(redrawn)}.click()`);
          drawAgainInPlace(redrawn);
          await approvedModel(other);
          await live.until(`!${itemOf(other)}`, "the page to refresh");
          assert.notEqual(await live.evaluate<string>(picture), before);
          if (view === "grid") assert.equal(await isSelected(redrawn), false);
        });

      test("the grid shows no old render of a model while the list of images is still being read", async () => {
        const [, , , , redrawn = ""] = MODELS;
        const picture = filesShownBy(tileOf(redrawn));
        const STEPS_READS =
          "performance.getEntriesByType('resource').filter(({ name }) => /api\\/steps/.test(name)).length";
        await openModels("grid", `${tileOf(redrawn)}?.querySelector('img')`);
        const before = await live.evaluate<string>(picture);
        await live.evaluate(`{
          const read = window.fetch;
          const held = new Promise((resolve) => { window.releaseTheList = resolve; });
          window.fetch = async (...request) => {
            if (String(request[0]?.url ?? request[0]).includes("/api/inbox")) await held;
            return read(...request);
          };
        }`);
        await live.evaluate(`document.querySelector('a[data-nav][href$="/activity"]').click()`);
        await live.until("!document.querySelector('.rv-tile')", "the other page");
        const reads = await live.evaluate<number>(STEPS_READS);
        drawAgainInPlace(redrawn);
        await live.until(`${STEPS_READS} > ${reads + 1}`, "the steps to be read again", 20_000);
        await sleep(500);
        await live.evaluate(`document.querySelector('a[data-nav][href$="/review"]').click()`);
        await live.until(tileOf(redrawn), "the grid before the list is read");
        const shown = await live.evaluate<string>(picture);
        await live.evaluate("window.releaseTheList()");
        assert.notEqual(shown, before);
      });

      test("Undo in the grid selects again only the pictures that did not change", async () => {
        const [redrawn = "", kept = "", other = ""] = await openGrid();
        await live.evaluate(`${tileOf(redrawn)}.click(); ${tileOf(kept)}.click()`);
        await live.evaluate("document.querySelector('[data-action=grid-approve]').click()");
        await live.until("document.querySelector('[data-held]')", "the approval to be held");
        drawAgainInPlace(redrawn);
        await approvedFromTheChat(other);
        await live.evaluate("document.querySelector('[data-held] .btn').click()");
        await live.until(`${tileOf(redrawn)} && ${tileOf(kept)}`, "both tiles to come back");
        assert.deepEqual([await isSelected(redrawn), await isSelected(kept)], [false, true]);
      });

      const waysOut: [string, string, string][] = [
        ["one by one", "document.querySelector('[data-mode=one]').click()", "document.querySelector('.rv-stage')"],
        [
          "another page",
          "document.querySelector('a[data-nav][href$=\"/activity\"]').click()",
          "!document.querySelector('.rv-tile')",
        ],
      ];
      for (const [place, leave, left] of waysOut)
        test(`a picture drawn again while the person was on ${place} is no longer selected in the grid`, async () => {
          const [redrawn = "", kept = "", other = ""] = await openGrid();
          await live.evaluate(`${tileOf(redrawn)}.click(); ${tileOf(kept)}.click()`);
          await live.evaluate(leave);
          await live.until(left, place);
          drawAgainInPlace(redrawn);
          const reads =
            "performance.getEntriesByType('resource').filter(({ name }) => /api\\/steps/.test(name)).length";
          const before = await live.evaluate<number>(reads);
          const request = { asset: other, round: "r1", stage: "final", decision: "approved", comment: "" };
          assert.equal((await send("stage-reviews", request)).status, 200);
          await live.until(`${reads} > ${before}`, "the page to refresh");
          await sleep(1000);
          await live.evaluate(
            "(document.querySelector('[data-mode=grid]') ?? document.querySelector('a[data-nav][href$=\"/review\"]')).click()",
          );
          await live.until(`${tileOf(redrawn)} && ${tileOf(kept)} && !${tileOf(other)}`, "the grid again");
          assert.deepEqual([await isSelected(redrawn), await isSelected(kept)], [false, true]);
        });

      test("a grid redo names the picture that was decided while its cost was asked", async () => {
        const [first = "", second = ""] = await openGrid();
        await live.evaluate(`${tileOf(first)}.click(); ${tileOf(second)}.click()`);
        await live.evaluate("document.querySelector('[data-action=grid-redo]').click()");
        await live.until("document.querySelector('#grid-note')", "the note");
        await live.evaluate(
          "(() => { const note = document.querySelector('#grid-note'); note.value = 'a wider base'; note.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('[data-action=grid-redo]').click(); })()",
        );
        await live.until("document.querySelector('dialog[open] .approve')", "the estimate");
        await approvedFromTheChat(first);
        await live.evaluate("document.querySelector('dialog[open] .approve').click()");
        await live.until(
          `${ERROR}.includes("Not recorded: ${first} no longer waits here.")`,
          "the name of the image left out",
        );
        await live.evaluate("document.querySelector('[data-held] .btn').click()");
      });
    });

    test("a grid approval leaves out the picture drawn again unseen", async () => {
      await open("grid", "document.querySelectorAll('.rv-tile').length > 1");
      const [kept, redrawn] = await browser.evaluate<string[]>(
        "[...document.querySelectorAll('.rv-tile')].slice(0, 2).map((tile) => { (tile.matches('[data-action=grid-tile]') ? tile : tile.querySelector('[data-action=grid-tile]')).click(); return tile.dataset.key.split('|')[0]; })",
      );
      drawAgainInPlace(redrawn as string);
      await browser.evaluate("document.querySelector('[data-action=grid-approve]').click()");
      await browser.evaluate("window.dispatchEvent(new Event('pagehide'))");
      await browser.until(
        "/not recorded: .*drawn again/.test(document.querySelector('.toast.error')?.textContent)",
        "the refusal",
      );
      assert.ok(decided().includes(kept as string));
      assert.ok(!decided().includes(redrawn as string));
    });
  });
});
