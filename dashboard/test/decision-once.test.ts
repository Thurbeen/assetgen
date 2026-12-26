import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, test } from "node:test";
import { addBatch, batch, cli, makeWorld, stage, tempDir, type World } from "../../core/test/runner/support.ts";
import { Browser, findChromium } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const ANSWER_LIMIT_MS = 30_000;

type Manifest = {
  rounds: Record<
    string,
    { stages: Record<string, { outputs: Record<string, string>; files?: Record<string, string> }> }
  >;
};

describe("a decision is recorded once for each click", () => {
  let world: World;
  let dashboard: { server: ChildProcess; base: string };
  let told: string;
  let drawn: string[];

  const manifestOf = (asset: string) => join(world.store, asset, "manifest.json");
  const manifest = (asset: string) => JSON.parse(readFileSync(manifestOf(asset), "utf8")) as Manifest;
  const entriesOf = (file: string, asset: string) => {
    const path = join(world.store, "_pipeline", file);
    if (!existsSync(path)) return [];
    const { entries } = JSON.parse(readFileSync(path, "utf8")) as { entries: { asset: string }[] };
    return entries.filter((entry) => entry.asset === asset);
  };
  const timesTold = (asset: string) =>
    existsSync(told)
      ? readFileSync(told, "utf8")
          .split("\0")
          .filter((line) => line.includes(asset)).length
      : 0;
  const send = async (path: string, click: string | undefined, body: object) => {
    const answer = await fetch(`${dashboard.base}/p/demo/api/${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: dashboard.base,
        ...(click === undefined ? {} : { "Decision-Id": click }),
      },
      body: JSON.stringify(body),
    });
    return { status: answer.status, body: await answer.json() };
  };
  const redo = (asset: string, round = "r1") => ({
    asset,
    round,
    stage: "concept",
    decision: "redo",
    comment: "wider",
    seen: Object.values(manifest(asset).rounds[round]?.stages.concept?.outputs ?? {}).map((sha) => sha.slice(0, 12)),
  });
  const comment = (asset: string) => ({ asset, round: "m1", decision: "comment", text: "wider" });

  const holdTheReviews = () => {
    const lock = new DatabaseSync(join(world.store, "_pipeline", ".reviews.lock"));
    lock.exec("BEGIN EXCLUSIVE");
    return () => lock.close();
  };

  before(async () => {
    world = makeWorld();
    const assets = ["tin_cup", "tin_bowl", "tin_jug", "tin_plate", "tin_kettle", "tin_ladle"];
    assert.equal(addBatch(world, batch(world, "r1", assets, [stage("concept")])).code, 0);
    assert.equal(cli(world, "run").code, 0);
    const folder = tempDir("dashboard-once");
    told = join(folder, "told");
    const tell = join(folder, "tell");
    writeFileSync(tell, `#!/bin/sh\nprintf '%s\\0' "$*" >> "${told}"\n`);
    chmodSync(tell, 0o755);
    drawn = ["oak_stool", "oak_bench", "oak_shelf", "oak_table", "oak_chair", "oak_desk", "oak_crate"];
    for (const asset of drawn) {
      const picture = `concept/m1/concept.png`;
      const made = { rounds: { m1: { stages: { concept: { files: { [picture]: `sha-${asset}` } } } } } };
      mkdirSync(join(world.store, asset, "concept", "m1"), { recursive: true });
      writeFileSync(join(world.store, asset, picture), "a picture");
      writeFileSync(manifestOf(asset), JSON.stringify(made));
    }
    const rows = drawn.map((id) => ({ id, kind: "prop", status: "covered", round: "m1", present: ["front"] }));
    writeFileSync(join(world.store, "_pipeline", "coverage.json"), JSON.stringify({ rows }));
    const progress = { coverage: "_pipeline/coverage.json" };
    const config = join(folder, "dashboard.json");
    const review = { decisions: "_pipeline/approvals.json", notify: [{ name: "images", command: [tell] }] };
    writeFileSync(
      config,
      JSON.stringify({ projects: [{ id: "demo", name: "Demo", store: world.store, progress, review }] }),
    );
    dashboard = await startDashboard(["--config", config], { env: world.env });
  });

  after(() => dashboard?.server.kill());

  test("a stored review answers as stored when the current version cannot be read, and a repeat records nothing", async () => {
    const current = join(world.store, "_pipeline", "current.json");
    writeFileSync(current, "not a document");
    const { decision: _redo, ...asked } = redo("tin_kettle");
    const approve = () =>
      send("stage-reviews", "click-with-a-broken-current", { ...asked, decision: "approved", comment: "" });
    const first = await approve();
    const again = await approve();
    rmSync(current);
    assert.deepEqual([first.status, again.status], [200, 200]);
    assert.match(first.body.current_version_unknown, /current\.json/);
    assert.equal(entriesOf("reviews.json", "tin_kettle").length, 1);
  });

  test("the same click sent twice records one comment, tells the drawing agent once, and gets one answer", async () => {
    const [first, repeat] = await Promise.all([
      send("decisions", "click-1", comment("oak_stool")),
      send("decisions", "click-1", comment("oak_stool")),
    ]);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.deepEqual(repeat, first);
    assert.deepEqual(await send("decisions", "click-1", comment("oak_stool")), first);
    assert.equal(entriesOf("approvals.json", "oak_stool").length, 1);
    assert.equal(timesTold("oak_stool"), 1);
  });

  for (const [what, clicks] of [
    ["two clicks", ["click-2", "click-3"]],
    ["two requests without an id", [undefined, undefined]],
  ] as const)
    test(`${what} with the same words are two comments`, async () => {
      const asset = what === "two clicks" ? "oak_bench" : "oak_shelf";
      for (const click of clicks) assert.equal((await send("decisions", click, comment(asset))).status, 200);
      assert.equal(entriesOf("approvals.json", asset).length, 2);
      assert.equal(timesTold(asset), 2);
    });

  test("the same click sent twice asks for one redo of a stage, and two clicks for two", async () => {
    const asked = redo("tin_cup");
    const [first, repeat] = await Promise.all([
      send("stage-reviews", "click-4", asked),
      send("stage-reviews", "click-4", asked),
    ]);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.deepEqual(repeat, first);
    assert.equal(entriesOf("reviews.json", "tin_cup").length, 1);
    assert.equal((await send("stage-reviews", "click-5", asked)).status, 200);
    assert.equal(entriesOf("reviews.json", "tin_cup").length, 2);
  });

  test("the same click of the grid sent twice is recorded once", async () => {
    const { asset, seen, comment: words, ...shared } = redo("tin_bowl");
    const asked = { groups: [{ ...shared, assets: [asset], seen: { [asset]: seen } }], comment: words };
    const first = await send("stage-reviews/bulk", "click-6", asked);
    assert.deepEqual(first.body, { recorded: 1, failed: [] });
    assert.deepEqual(await send("stage-reviews/bulk", "click-6", asked), first);
    assert.equal(entriesOf("reviews.json", "tin_bowl").length, 1);
  });

  test("two equal redos that both wait give one job, and one asked after the first has run gives a new one", async () => {
    const roundsOf = () => Object.keys(manifest("tin_plate").rounds);
    const askAndRun = async (round: string, clicks: string[]) => {
      for (const click of clicks)
        assert.equal((await send("stage-reviews", click, redo("tin_plate", round))).status, 200);
      assert.equal(cli(world, "run").code, 0);
    };
    await askAndRun("r1", ["click-8", "click-9"]);
    assert.equal(roundsOf().length, 2);
    await askAndRun(roundsOf().at(-1) as string, ["click-10"]);
    assert.equal(roundsOf().length, 3);
  });

  test("while another program records a decision, a post is answered at once, and its repeat records once", async () => {
    const asked = { ...redo("tin_ladle"), decision: "approved", comment: "" };
    const { asset, seen, round, stage: step } = asked;
    const ofTheGrid = {
      groups: [{ round, stage: step, decision: "approved", assets: [asset], seen: { [asset]: seen } }],
      comment: "",
    };
    const clicks = [
      ["stage-reviews", asked],
      ["stage-reviews/bulk", ofTheGrid],
    ] as const;
    const release = holdTheReviews();
    const started = performance.now();
    const answers = await Promise.all(clicks.map(([path, body]) => send(path, `held-${path}`, body)));
    const waitedMs = performance.now() - started;
    release();
    assert.deepEqual(
      answers.map(({ status }) => status),
      [503, 503],
    );
    for (const { body } of answers) assert.match(body.error, /another decision is being recorded.*try again/i);
    assert.ok(waitedMs < 1000, `the answers took ${waitedMs} ms`);
    assert.equal(entriesOf("reviews.json", asset).length, 0);
    for (let time = 0; time < 2; time++)
      assert.equal((await send("stage-reviews", "held-stage-reviews", asked)).status, 200);
    assert.equal(entriesOf("reviews.json", asset).length, 1);
    assert.deepEqual((await send("stage-reviews/bulk", "held-stage-reviews/bulk", ofTheGrid)).body, {
      recorded: 1,
      failed: [],
    });
  });

  test("a refused decision can be sent again under its id", async () => {
    const asked = redo("tin_jug");
    assert.equal((await send("stage-reviews", "click-7", { ...asked, comment: "" })).status, 409);
    assert.equal((await send("stage-reviews", "click-7", asked)).status, 200);
  });

  describe("on the page", {
    skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
  }, () => {
    let browser: Browser;
    const NOTE = "document.querySelector('.review .unanswered')";
    const BOX = "document.querySelector('#comment-text')";
    const TOASTS = "document.querySelector('.toasts').textContent";
    const commentWhenTheFirstRequest = async (asset: string, fate: string) => {
      await browser.open(`${dashboard.base}/p/demo/assets?filter=all&asset=${asset}`, BOX);
      await browser.evaluate(`{
        const [later, ask] = [window.setTimeout, window.fetch];
        window.setTimeout = (run, ms, ...more) => later(run, ms === ${ANSWER_LIMIT_MS} ? 300 : ms, ...more);
        window.clicks = [];
        window.fetch = (url, options) => {
          if (options?.method !== "POST") return ask(url, options);
          window.clicks.push(options.headers["Decision-Id"]);
          return window.clicks.length > 1 ? ask(url, options) : (${fate})(() => ask(url, options));
        };
        ${BOX}.focus();
      }`);
      await browser.type("wider");
      await browser.key("Enter", 2);
      await browser.evaluate("window.dispatchEvent(new Event('pagehide'))");
      await browser.until(`/not answered your decision on ${asset}/.test(${TOASTS})`, "the message");
      await browser.evaluate("document.activeElement.blur()");
      const title = "document.querySelector('.review h2')?.textContent.trim()";
      for (let step = 0; step < drawn.length && (await browser.evaluate(title)) !== asset; step++)
        await browser.key("k");
      assert.equal(await browser.evaluate(title), asset);
      assert.match(await browser.evaluate<string>(`${NOTE}.textContent`), /has not answered/);
    };

    before(async () => {
      browser = await Browser.launch(chromium as string);
    });
    after(() => browser?.close());

    for (const [what, asset, fate] of [
      ["was lost", "oak_table", "() => new Promise(() => {})"],
      ["arrived but its answer was lost", "oak_chair", "(send) => send().then(() => new Promise(() => {}))"],
      [
        "arrived and then the connection broke",
        "oak_desk",
        "(send) => send().then(() => Promise.reject(new TypeError('offline')))",
      ],
    ] as const)
      test(`a comment whose request ${what} can be tried again without a reload, and is recorded once`, async () => {
        await commentWhenTheFirstRequest(asset, fate);
        await browser.evaluate(`${NOTE}.querySelector("button").click()`);
        await browser.until(`!${NOTE} && ${BOX}.value === ""`, "the answer");
        assert.equal(entriesOf("approvals.json", asset).length, 1);
        assert.equal(timesTold(asset), 1);
        const clicks = await browser.evaluate<string[]>("window.clicks");
        assert.equal(clicks.length, 2);
        assert.equal(new Set(clicks).size, 1);
      });

    test("an answer that only comes late still counts", async () => {
      await commentWhenTheFirstRequest(
        "oak_crate",
        "(send) => send().then((answer) => new Promise((resolve) => { window.answerNow = () => resolve(answer); }))",
      );
      await browser.until("window.answerNow", "the held answer");
      await browser.evaluate("window.answerNow()");
      await browser.until(`!${NOTE} && ${BOX}.value === ""`, "the answer");
      assert.equal(entriesOf("approvals.json", "oak_crate").length, 1);
      assert.equal(await browser.evaluate("document.querySelectorAll('.toast.error').length"), 0);
    });
  });
});
