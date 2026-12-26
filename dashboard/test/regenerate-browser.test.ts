import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { AGENT_TASK_HEADER } from "../../core/src/capabilities.ts";
import { REQUESTS_FILE } from "../../core/src/regenerate-requests.ts";
import { creations, enabled, rentalWorld, startProvider, writeSettings } from "../../core/test/rental/support.ts";
import { batch, fakeWorker, stage, tempDir } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS, type Viewport } from "./browser.ts";
import { answer, fileOf, type Side } from "./command-support.ts";
import { startDashboard } from "./dashboard-server.ts";
import {
  made,
  modelFile,
  pictureFile,
  placeOnARentedGpu,
  queuedIn,
  type Request,
  SHAPE,
} from "./regenerate-support.ts";

const chromium = findChromium();
const viewportOf = (name: string) => VIEWPORTS.find((v) => v.name === name) as Viewport;
const LAPTOP = viewportOf("laptop");
const PHONE = viewportOf("phone-390");
const BOTH = [LAPTOP, PHONE];
const SECRET = "secret-for-regenerate-tests";
const RUN_ENDS_MS = 60_000;
const UNCHANGED_FOR_MS = 7_000;
const STEP_SHOWS_MS = 20_000;

const SHEET = "document.querySelector('dialog[open].regenerate')";
const CONTROL = '.asset-bar [data-action="regenerate"]';
const CONFIRM = `${SHEET}.querySelector('button[value="ok"]')`;
const PLANNED = `${SHEET}?.querySelector('.regenerate-plan:not([aria-busy="true"]) [data-does]')`;
const STEPS = `Object.fromEntries([...${SHEET}.querySelectorAll('.regenerate-plan [data-does]')].map((e) => [e.dataset.step, e.dataset.does]))`;
const TEXT = (selector: string) => `(document.querySelector(${JSON.stringify(selector)})?.innerText ?? '')`;
const TOASTS = TEXT("#toasts");
const VERSIONS = "[...document.querySelectorAll('.version-entry b')].map((e) => e.textContent)";
const SIDEWAYS =
  "document.documentElement.scrollWidth > innerWidth || [...document.querySelectorAll('dialog[open], .asset-bar')].some((e) => e.scrollWidth > e.clientWidth || e.getBoundingClientRect().right > innerWidth)";
const CORAL = `(() => {
  const probe = document.createElement('i');
  probe.style.color = 'var(--coral)';
  document.body.append(probe);
  const tone = getComputedStyle(probe).color;
  probe.remove();
  return [...document.querySelectorAll('body *')]
    .filter((e) => e.getBoundingClientRect().width > 1 && [getComputedStyle(e).backgroundColor, getComputedStyle(e).borderTopColor].includes(tone))
    .map((e) => e.textContent.trim());
})()`;

type Page = { at: Side; browser: Browser; assets: string; server: ChildProcess };

async function pageOn(at: Side): Promise<Page> {
  const config = JSON.parse(readFileSync(at.config, "utf8"));
  const folder = tempDir("regenerate-page");
  const secret = join(folder, "secret");
  writeFileSync(secret, SECRET);
  writeFileSync(
    at.config,
    JSON.stringify({ ...config, fleet: { command: ["fleet"], access: { secret_file: secret } } }),
  );
  const { server, base } = await startDashboard(["--config", at.config], {
    env: { ...at.world.env, XDG_STATE_HOME: join(folder, "state") },
  });
  const browser = await Browser.launch(chromium as string);
  const assets = `${base}/p/demo/assets`;
  await browser.open(assets, "document.querySelector('.asset-tile')");
  await browser.evaluate(`localStorage.setItem('thurcast-fleet-secret', ${JSON.stringify(SECRET)})`);
  return { at, browser, assets, server };
}

async function leave(page: Page | undefined) {
  await page?.browser.close();
  page?.server.kill();
}

const requestsIn = ({ world }: Side): Request[] => {
  const file = join(world.store, REQUESTS_FILE);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { requests: Request[] }).requests : [];
};
const requestFor = (at: Side, asset: string) => requestsIn(at).filter(({ assets }) => assets.includes(asset));

const click = ({ browser }: Page, selector: string) =>
  browser.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);

async function openAsset({ browser, assets }: Page, asset: string, viewport = LAPTOP) {
  await browser.viewport(viewport);
  await browser.open(`${assets}?asset=${asset}`, `document.querySelector('${CONTROL}')`);
}

async function openSheet(page: Page) {
  await click(page, CONTROL);
  await page.browser.until(PLANNED, "the plan");
}

async function say({ browser }: Page, comment: string) {
  await browser.evaluate(`${SHEET}.querySelector('[name="comment"]').focus()`);
  await browser.type(comment);
}

async function choose({ browser }: Page, field: "mode" | "from", value: string) {
  await browser.evaluate(`(() => {
    const field = ${SHEET}.querySelector(${JSON.stringify(field === "mode" ? `[name="mode"][value="${value}"]` : '[name="from"]')});
    if (field.type === 'radio') field.click();
    else {
      field.value = ${JSON.stringify(value)};
      field.dispatchEvent(new Event('change', { bubbles: true }));
    }
  })()`);
}

const confirmSays = ({ browser }: Page, words: string) =>
  browser.until(`${CONFIRM}.textContent === ${JSON.stringify(words)} && !${CONFIRM}.disabled`, `the button ${words}`);
const confirm = ({ browser }: Page) => browser.evaluate(`${CONFIRM}.click()`);
const closed = ({ browser }: Page) => browser.until(`!${SHEET}`, "the sheet to close");

describe("Regenerate, on the asset page and on the list", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let page: Page;

  before(async () => {
    const at = made(["lantern", "anvil", "kettle", "bell", "drum", "whistle", "horn"]);
    const drawn = { copies: { "concept.png": pictureFile("first", [200, 10, 10]) }, files: [] };
    const concept = stage("concept", { params: { seed: 1, ...drawn } });
    answer(at, "batch", "add", fileOf("b.json", batch(at.world, "pots-1", ["teapot"], [concept])));
    answer(at, "batch", "run", "pots-1");
    answer(at, "asset", "add-model", "teapot", modelFile("one"), "--still", pictureFile("still", [9, 9, 9]));
    const waits = stage("picture", { gate: "owner", params: { seed: 1 } });
    answer(at, "batch", "add", fileOf("b.json", batch(at.world, "stoves-1", ["stove"], [waits])));
    answer(at, "batch", "run", "stoves-1");
    page = await pageOn(at);
  });

  after(() => leave(page));

  for (const [viewport, asset] of [
    [LAPTOP, "lantern"],
    [PHONE, "anvil"],
  ] as const)
    test(`a comment and the default record a request and queue nothing, at ${viewport.name}`, async () => {
      const { at, browser } = page;
      const before = queuedIn(at).length;
      await openAsset(page, asset, viewport);
      await openSheet(page);
      assert.match(await browser.evaluate(TEXT("dialog.regenerate")), /Nothing is approved: every result waits/);
      await confirmSays(page, "Record the request");
      await confirm(page);
      await browser.until(`${TEXT("dialog.regenerate [role=alert]")}.includes('Say what is wrong')`, "the reason");
      assert.deepEqual(requestFor(at, asset), []);
      await say(page, "the handle is too thick");
      assert.equal(await browser.evaluate(SIDEWAYS), false);
      await confirm(page);
      await closed(page);
      await browser.until(`/Request recorded/.test(${TOASTS})`, "what happened");
      const line = TEXT(".asset-requests");
      await browser.until(`${line}.includes('the handle is too thick')`, "the request on the page");
      assert.match(
        await browser.evaluate(line),
        /^You asked on \d+ \w+: “the handle is too thick”\. Waiting for your agent/,
      );
      const [request, ...others] = requestFor(at, asset);
      assert.deepEqual([request?.state, request?.comment, others.length], ["open", "the handle is too thick", 0]);
      assert.equal(queuedIn(at).length, before);
      assert.equal(await browser.evaluate(SIDEWAYS), false);
      assert.equal(await browser.evaluate(`Boolean(document.querySelector('.asset-requests .approve'))`), false);
      await click(page, ".asset-requests button");
      await browser.until(`!document.querySelector('.asset-requests')`, "the request to be withdrawn");
      assert.equal(requestFor(at, asset)[0]?.state, "dismissed");
      assert.equal(queuedIn(at).length, before);
    });

  test("another seed on this computer runs, and the new version appears on the line", async () => {
    const { at, browser } = page;
    await openAsset(page, "kettle");
    await openSheet(page);
    await say(page, "the spout is bent");
    await choose(page, "mode", "new-seed");
    await browser.until(`/seed: 1 → 2/.test(${TEXT(".regenerate-plan")})`, "the new seed in the plan");
    assert.match(await browser.evaluate(TEXT(".regenerate-plan")), /This computer[\s\S]*nothing is billed/i);
    await confirmSays(page, "Regenerate now");
    await confirm(page);
    await closed(page);
    await browser.until(`/Version 2 of kettle: running/.test(${TOASTS})`, "what happened", RUN_ENDS_MS);
    assert.doesNotMatch(await browser.evaluate(TOASTS), /starting…/);
    await browser.until(`${VERSIONS}.includes('Version 2')`, "the new version", RUN_ENDS_MS);
    assert.ok(queuedIn(at).some(({ name }) => name.startsWith("regenerate-")));
  });

  test("a step made outside cannot be repeated, in plain words", async () => {
    await openAsset(page, "teapot");
    await openSheet(page);
    assert.deepEqual(await page.browser.evaluate(STEPS), { concept: "runs", game: "cannot" });
    const said = await page.browser.evaluate<string>(TEXT(".regenerate-plan"));
    assert.match(said, /cannot be repeated[\s\S]*made outside Thurcast: add the new file/);
  });

  test("starting from the second step keeps the first", async () => {
    await openAsset(page, "bell");
    await openSheet(page);
    assert.deepEqual(await page.browser.evaluate(STEPS), { picture: "runs", shape: "runs" });
    await choose(page, "from", "shape");
    await page.browser.until(`${PLANNED} && ${STEPS}.picture === 'kept'`, "the first step to be kept");
    assert.deepEqual(await page.browser.evaluate(STEPS), { picture: "kept", shape: "runs" });
  });

  test("only the settings that were changed are sent, and a wrong one is refused in place", async () => {
    const { browser } = page;
    await openAsset(page, "bell");
    await openSheet(page);
    await say(page, "coarser");
    await choose(page, "mode", "settings");
    const field = `${SHEET}.querySelector('[data-setting="shape.resolution"]')`;
    await browser.until(field, "the recorded settings");
    assert.equal(await browser.evaluate(`${field}.value`), "1536");
    await confirm(page);
    await browser.until(`${TEXT("dialog.regenerate [role=alert]")}.includes('Change at least one')`, "the reason");
    const type = (value: string) =>
      browser.evaluate(
        `(() => { const f = ${field}; f.value = '${value}'; f.dispatchEvent(new Event('input', { bubbles: true })); })()`,
      );
    await type("coarse");
    await browser.until(`${TEXT("dialog.regenerate [role=alert]")}.includes('must be a number')`, "the wrong value");
    await type("1024");
    await browser.until(`${PLANNED} && /1536 → 1024/.test(${TEXT(".regenerate-plan")})`, "the change in the plan");
    assert.deepEqual(await browser.evaluate(STEPS), { picture: "kept", shape: "runs" });
    await confirmSays(page, "Regenerate now");
    await browser.evaluate(`(() => {
      const send = window.fetch;
      window.fetch = (url, init = {}) => {
        if (String(url).endsWith('/api/regenerate')) window.sent = JSON.parse(init.body);
        return send(url, init);
      };
    })()`);
    await confirm(page);
    await closed(page);
    const sent = await browser.evaluate<{ mode: string; settings: object }>("window.sent");
    assert.deepEqual([sent.mode, sent.settings], ["settings", { shape: { resolution: 1024 } }]);
    await browser.until(`${VERSIONS}.includes('Version 2')`, "the new version", RUN_ENDS_MS);
  });

  for (const viewport of BOTH)
    test(`Escape closes the sheet, keeps the comment and leaves the asset open, at ${viewport.name}`, async () => {
      const { browser } = page;
      await openAsset(page, "horn", viewport);
      await openSheet(page);
      await say(page, "too short");
      await browser.key("Escape");
      await closed(page);
      assert.ok(await browser.evaluate(`Boolean(document.querySelector('${CONTROL}'))`));
      await openSheet(page);
      assert.equal(await browser.evaluate(`${SHEET}.querySelector('[name="comment"]').value`), "too short");
      if (viewport === PHONE) {
        const bottom = await browser.evaluate<number>(`innerHeight - ${SHEET}.getBoundingClientRect().bottom`);
        assert.ok(Math.abs(bottom) <= 1, `the sheet rests on the bottom edge: ${bottom}`);
      }
    });

  for (const viewport of BOTH)
    test(`one coral control at rest, and none of the bar is cut, at ${viewport.name}`, async () => {
      const { browser, assets } = page;
      await openAsset(page, "horn", viewport);
      const coral = await browser.evaluate<string[]>(CORAL);
      assert.equal(coral.length, 1, coral.join(" | "));
      assert.equal(await browser.evaluate(SIDEWAYS), false);
      await browser.open(assets, "document.querySelector('[data-action=\"regenerate-tick\"]')");
      await click(page, '[data-action="regenerate-tick"]');
      await browser.until(
        `document.querySelector('[data-action="regenerate-ticked"]')`,
        "the action for ticked assets",
      );
      const reached = `(() => { const r = document.querySelector('[data-action="regenerate-ticked"]').getBoundingClientRect(); return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.dataset.action; })()`;
      assert.equal(await browser.evaluate(reached), "regenerate-ticked", "nothing covers the action");
      const list = await browser.evaluate<string[]>(CORAL);
      assert.deepEqual(list, ["Start a run"]);
      assert.equal(await browser.evaluate(SIDEWAYS), false);
    });

  test("two ticked assets take one comment and get a new version each", async () => {
    const { browser, assets } = page;
    await browser.viewport(LAPTOP);
    await browser.open(assets, "document.querySelector('[data-action=\"regenerate-tick\"]')");
    for (const asset of ["drum", "whistle"])
      await click(page, `[data-action="regenerate-tick"][data-asset="${asset}"]`);
    await browser.until(`/2 assets ticked/.test(${TEXT(".ticked-bar")})`, "both ticks");
    await click(page, '[data-action="regenerate-ticked"]');
    await browser.until(PLANNED, "the plan");
    const folds = await browser.evaluate(
      `[...${SHEET}.querySelectorAll('.regenerate-plan details:not([open]) summary')].map((e) => e.textContent.split(' ')[0])`,
    );
    assert.deepEqual(folds, ["drum", "whistle"]);
    await say(page, "too dull");
    await choose(page, "mode", "new-seed");
    await confirmSays(page, "Regenerate now");
    await confirm(page);
    await closed(page);
    for (const asset of ["drum", "whistle"]) {
      await click(page, `.asset-tile[data-asset="${asset}"]`);
      await browser.until(`${VERSIONS}.includes('Version 2')`, `the new version of ${asset}`, RUN_ENDS_MS);
      const comments = await browser.evaluate(
        `[...document.querySelectorAll('.version-entry:last-child a > small:last-of-type')].map((e) => e.textContent)`,
      );
      assert.deepEqual(comments, ["“too dull”"]);
      await click(page, '.asset-bar [aria-label="Close"]');
      await browser.until(`!document.querySelector('.asset-view')`, "the list");
    }
  });

  test("an agent session is refused in the words of the route, and the sheet stays", async () => {
    const { at, browser } = page;
    await openAsset(page, "horn");
    await openSheet(page);
    await say(page, "too short");
    await browser.evaluate(`(() => {
      const send = window.fetch;
      window.fetch = (url, init = {}) => send(url, { ...init, headers: { ...init.headers, '${AGENT_TASK_HEADER}': 'props' } });
    })()`);
    await confirm(page);
    await browser.until(`/only a person asks for this/.test(${TEXT("dialog.regenerate [role=alert]")})`, "the refusal");
    assert.deepEqual(requestFor(at, "horn"), []);
  });

  test("only the new version starts, and other work in the queue stays there", async () => {
    const { at, browser } = page;
    const other = batch(at.world, "other-1", ["ladle"], [stage("picture", { params: { seed: 1 } })]);
    answer(at, "batch", "add", fileOf("b.json", other));
    await openAsset(page, "horn");
    await openSheet(page);
    await say(page, "too short");
    await choose(page, "mode", "new-seed");
    await confirmSays(page, "Regenerate now");
    await confirm(page);
    await closed(page);
    await browser.until(`${VERSIONS}.includes('Version 2')`, "the new version", RUN_ENDS_MS);
    const states = Object.fromEntries(queuedIn(at).map(({ name, state }) => [name, state]));
    assert.equal(states["other-1"], "queued");
  });

  test("a finished step shows while the next one still runs", async () => {
    const { at, browser } = page;
    const released = (step: string) => join(tempDir("held-steps"), step);
    const [picture, shape] = [released("picture"), released("shape")];
    const release = (file: string) => writeFileSync(file, "");
    for (const file of [picture, shape]) release(file);
    const steps = [
      stage("picture", { params: { seed: 1, draws_from: ["seed"], hold_until_file: picture } }),
      stage("shape", { needs: ["picture"], placement: "cpu", params: { seed: 1, hold_until_file: shape } }),
    ];
    answer(at, "batch", "add", fileOf("b.json", batch(at.world, "mugs-1", ["mug"], steps)));
    answer(at, "batch", "run", "mugs-1");
    for (const file of [picture, shape]) rmSync(file);
    const stateOf = (step: string) => TEXT(`.step-line [data-stage="${step}"] .line-state`);
    await openAsset(page, "mug");
    await openSheet(page);
    await say(page, "too plain");
    await choose(page, "mode", "new-seed");
    await confirmSays(page, "Regenerate now");
    await confirm(page);
    await closed(page);
    try {
      await browser.until(`/running/.test(${stateOf("picture")})`, "the first step to run", RUN_ENDS_MS);
      await sleep(UNCHANGED_FOR_MS);
      release(picture);
      await browser.until(`/done/.test(${stateOf("picture")})`, "the result of the first step", STEP_SHOWS_MS);
      assert.doesNotMatch(await browser.evaluate(stateOf("shape")), /done/);
    } finally {
      for (const file of [picture, shape]) release(file);
    }
    await browser.until(`/done/.test(${stateOf("shape")})`, "the last result", RUN_ENDS_MS);
  });

  test("beside a waiting review, Regenerate is never the coral control", async () => {
    const { browser } = page;
    await openAsset(page, "stove");
    await browser.until(`document.querySelector('.asset-bar a[href*="review"]')`, "the link to the review");
    const look = `document.querySelector('${CONTROL}').className`;
    assert.match(await browser.evaluate(look), /\bghost\b/);
    assert.doesNotMatch(await browser.evaluate(look), /\bapprove\b/);
  });
});

describe("Regenerate a version with a rented step", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let page: Page | undefined;
  after(() => leave(page));

  for (const viewport of BOTH)
    test(`shows the cost, and is held with nothing rented, at ${viewport.name}`, async (t) => {
      const provider = await startProvider(t);
      const world = rentalWorld();
      const config = join(tempDir("regenerate-config"), "dashboard.json");
      writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", store: world.store }] }));
      const at: Side = { world, config };
      writeSettings(world, enabled(provider, { prices: { "NVIDIA GeForce RTX 4090": 0.89 } }));
      const workers = JSON.parse(JSON.stringify({ gpu: fakeWorker(world) }));
      const shape = stage("shape", { worker: "gpu", params: SHAPE });
      answer(at, "batch", "add", fileOf("b.json", batch(world, "props-1", ["lantern"], [shape], { workers })));
      answer(at, "batch", "run", "props-1");
      placeOnARentedGpu(at);
      page = await pageOn(at);
      const { browser } = page;
      await openAsset(page, "lantern", viewport);
      await openSheet(page);
      await say(page, "the glass looks flat");
      assert.match(await browser.evaluate(TEXT(".regenerate-plan")), /When your agent starts it, it is queued on hold/);
      await choose(page, "mode", "new-seed");
      await confirmSays(page, "Queue on hold");
      const said = await browser.evaluate<string>(TEXT(".regenerate-plan"));
      assert.match(said, /Rented GPU/);
      assert.match(said, /about \$0\.\d\d/);
      assert.match(said, /on hold[\s\S]*release/i);
      assert.match(said, /\$5\.00[\s\S]*\$100\.00/);
      assert.equal(await browser.evaluate(SIDEWAYS), false);
      await confirm(page);
      await closed(page);
      await browser.until(`/on hold/i.test(${TOASTS}) && /nothing is rented/i.test(${TOASTS})`, "what happened");
      const queued = queuedIn(at).find(({ name }) => name.startsWith("regenerate-"));
      assert.equal(queued?.state, "stopped");
      assert.deepEqual(creations(await provider.state()), []);
      await leave(page);
      page = undefined;
    });
});
