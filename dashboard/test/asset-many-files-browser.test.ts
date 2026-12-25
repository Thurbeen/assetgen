import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { tempDir } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS } from "./browser.ts";
import { answer, projectWithRules } from "./command-support.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const VIEWS = VIEWPORTS.filter(({ name }) => ["laptop", "phone-390"].includes(name));

const FILES = 420;
const FIRST_FILES = 6;
const NAME = "Trim: every frame";
const STEP = "trim-every-frame";
const ANSWER_WITHIN_MS = 3000;

const DOT = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const MOST_PICTURES = 12;

const PICTURES = 20;

const DRAWS_FRAMES = `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const dot = Buffer.from("${DOT}", "base64");
for (let n = 1; n <= ${FILES}; n += 1) {
  const text = Buffer.from(process.env.THURCAST_SET_look + n);
  const isPicture = n <= ${PICTURES};
  const name = "frame-" + String(n).padStart(3, "0") + (isPicture ? ".png" : ".txt");
  writeFileSync(join(process.argv[2], name), isPicture ? Buffer.concat([dot, text]) : text);
}
`;

const READY = "document.querySelector('.step-line a small')";
const BLOCK = `document.querySelector('.asset-step[data-step="${STEP}"]')`;
const SHOWN_FILES = `[...${BLOCK}.querySelectorAll('.stage-file')].filter((e) => e.checkVisibility()).length`;

describe("Assets: a step an agent ran with hundreds of files", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let browser: Browser;
  let dashboard: { server: ChildProcess; base: string };

  before(async () => {
    const at = projectWithRules();
    const draws = join(tempDir("many-files"), "frames.mjs");
    writeFileSync(draws, DRAWS_FRAMES);
    const run = (name: string, look: string, ...more: string[]) =>
      answer(
        at,
        ...["step", "run", "chest", name, "--kind", "crate", "--tool", "frames@1.0.0", "--set", `look=${look}`],
        ...more,
        ...["--", process.execPath, draws, "{out}"],
      );
    run("Cut the sheets", "plain");
    run(NAME, "short", "--from", "cut-the-sheets");
    run(NAME, "shorter", "--from", "cut-the-sheets");
    dashboard = await startDashboard(["--config", at.config], { env: at.world.env });
    browser = await Browser.launch(chromium as string);
  });

  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  for (const viewport of VIEWS) {
    test(`the drawer names the step as it was named, counts its files and shows the first ones, at ${viewport.name}`, async () => {
      await browser.viewport(viewport);
      await browser.open(`${dashboard.base}/p/demo/assets?asset=chest&stage=${STEP}`, `${READY} && ${BLOCK}`);
      const names = "[...document.querySelectorAll('.step-line b')].map((e) => e.textContent)";
      assert.deepEqual(await browser.evaluate(names), ["Cut the sheets", NAME]);
      const made = await browser.evaluate<string>(`${BLOCK}.querySelector('.made-it').innerText`);
      assert.match(made, new RegExp(`${NAME}: ${FILES} files`));
      assert.doesNotMatch(made, /frame-0\d\d/);
      assert.match(await browser.evaluate<string>(`${BLOCK}.querySelector('h3').textContent`), new RegExp(`^${NAME}`));
      await browser.until(`${BLOCK}.querySelector('.stage-file')`, "its files");
      assert.equal(await browser.evaluate(SHOWN_FILES), FIRST_FILES);
      await browser.evaluate(`${BLOCK}.querySelector('.more-files summary').click()`);
      await browser.until(`${SHOWN_FILES} === ${FILES}`, "every file");
      assert.equal(
        await browser.evaluate(
          "(() => { const d = document.querySelector('.asset-details'); return d.scrollWidth > d.clientWidth; })()",
        ),
        false,
      );
    });
  }

  test("the question before a rerun names the step as the page does", async () => {
    await browser.open(`${dashboard.base}/p/demo/assets?asset=chest&stage=${STEP}`, `${READY} && ${BLOCK}`);
    for (const action of ["rerun", "stage-only"]) {
      const button = `${BLOCK}.querySelector('.stage-actions [data-action="${action}"]')`;
      await browser.until(button, action);
      await browser.evaluate(`${button}.click()`);
      await browser.until("document.querySelector('dialog[open] h3')", "the question");
      assert.match(
        await browser.evaluate("document.querySelector('dialog[open] h3').textContent"),
        new RegExp(` ${NAME} of chest`),
      );
      await browser.evaluate("document.querySelector('dialog[open]').close()");
    }
  });

  test("the row of pictures under the result stays short", async () => {
    const pictures = "document.querySelectorAll('.asset-hero [data-action=\"hero-view\"]').length";
    await browser.open(`${dashboard.base}/p/demo/assets?asset=chest`, `${READY} && ${pictures}`);
    assert.equal(await browser.evaluate(pictures), MOST_PICTURES);
  });

  test("the comparison names the step as it was named", async () => {
    const steps = "[...document.querySelectorAll('.compare-step h3')].map((e) => e.textContent)";
    await browser.open(`${dashboard.base}/p/demo/assets?asset=chest&compare=1-2`, `${steps}.length`);
    assert.deepEqual(await browser.evaluate(steps), ["Cut the sheets", NAME]);
  });

  test("what the page asks for is answered at once", async () => {
    for (const route of ["asset-steps?asset=chest", "asset-compare?asset=chest&a=1&b=2", "asset?id=chest"]) {
      const started = performance.now();
      const answered = await fetch(`${dashboard.base}/p/demo/api/${route}`);
      await answered.arrayBuffer();
      const took = Math.round(performance.now() - started);
      assert.equal(answered.status, 200, route);
      assert.ok(took < ANSWER_WITHIN_MS, `${route} took ${took} ms`);
    }
  });
});
