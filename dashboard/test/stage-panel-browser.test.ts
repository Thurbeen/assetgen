import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { addBatch, batch, cli, makeWorld, stage as stageOf } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();

const writeJson = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

describe("the Pipeline page's step panel shows what ran, and who is there now", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let root: string;
  let base: string;
  let server: ChildProcess;
  let browser: Browser;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "thurcast-stage-panel-"));
    const world = makeWorld();
    const drafts = batch(
      world,
      "drafts",
      ["pear"],
      [stageOf("preview", { gate: "owner", params: { files: ["a.png"] } })],
    );
    assert.equal(addBatch(world, drafts).code, 0);
    assert.equal(cli(world, "run").code, 0);
    const shaped = batch(world, "kiln", ["plum"], [stageOf("shape"), stageOf("texture", { needs: ["shape"] })]);
    assert.equal(addBatch(world, shaped).code, 0);
    const config = join(root, "config", "dashboard.json");
    writeJson(config, { title: "Fixture", projects: [{ id: "orchard", name: "Orchard", store: world.store }] });
    ({ server, base } = await startDashboard(["--config", config], {
      env: { PATH: process.env.PATH ?? "", XDG_STATE_HOME: join(root, "state") },
    }));
    browser = await Browser.launch(chromium as string);
    await browser.viewport(VIEWPORTS[0] as (typeof VIEWPORTS)[number]);
  });

  after(async () => {
    await browser?.close();
    server?.kill();
    rmSync(root, { recursive: true, force: true });
  });

  test("a panel opened by its address shows each asset once and never reads every step", async () => {
    await browser.open(
      `${base}/p/orchard/pipeline?stage=shape`,
      "document.querySelector('.stage-here .station-pics a')",
    );
    assert.deepEqual(
      await browser.evaluate(
        `[...document.querySelectorAll('.stage-here .station-pics a')].map((link) => link.getAttribute('aria-label'))`,
      ),
      ["plum: its run"],
    );
    assert.equal(
      await browser.evaluate(
        `performance.getEntriesByType("resource").filter(({ name }) => name.endsWith("/api/steps")).length`,
      ),
      0,
    );
  });

  test("an open panel does not move when the pictures and the list of its assets arrive", async () => {
    const { identifier } = await browser.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `const send = window.fetch;
        const late = new Promise((release) => { window.release = release; });
        window.fetch = async (...args) => {
          if (/[/]api[/](paths|workflow[/]graph)/.test(String(args[0]))) await late;
          return send(...args);
        };`,
    });
    const HERE = `(() => {
      const here = document.querySelector('.stage-here');
      const { width, height } = here.getBoundingClientRect();
      return { width, height, words: here.querySelector('.note').textContent, pictures: here.querySelectorAll('.pic').length };
    })()`;
    try {
      await browser.open(`${base}/p/orchard/pipeline?stage=shape`, "document.querySelector('.stage-here .note')");
      const before = await browser.evaluate<{ words: string }>(HERE);
      assert.match(before.words, /1 here now/);
      await browser.evaluate("window.release()");
      await browser.until("document.querySelector('.stage-here a.btn[href]')", "the list");
      await browser.until("document.querySelector('.stage-here .station-pics a')", "the pictures");
      assert.deepEqual(await browser.evaluate(HERE), before);
    } finally {
      await browser.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    }
  });

  test("an open panel whose commands could not be read once gets them later", async () => {
    const { identifier } = await browser.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `const send = window.fetch;
        window.refused = 0;
        window.fetch = (...args) => String(args[0]).endsWith("/api/capabilities") && window.refused++ === 0
          ? Promise.resolve(new Response("", { status: 500 }))
          : send(...args);`,
    });
    try {
      await browser.open(`${base}/p/orchard/pipeline?stage=shape`, "document.querySelector('.stage-panel')");
      await browser.until("window.refused > 0", "the read that fails", 20_000);
      await browser.until(
        `/thurcast /.test(document.querySelector('.stage-panel .pf-doors')?.textContent ?? "")`,
        "the commands of the step",
        20_000,
      );
    } finally {
      await browser.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    }
  });

  test("on a phone an open panel hides the lines with their headings", async () => {
    await browser.viewport(VIEWPORTS.find(({ width }) => width === 390) as (typeof VIEWPORTS)[number]);
    try {
      await browser.open(`${base}/p/orchard/pipeline?stage=shape`, "document.querySelector('.stage-panel')");
      assert.deepEqual(
        await browser.evaluate(
          `[...document.querySelectorAll('.path-line h3')].map((heading) => heading.getClientRects().length)`,
        ),
        [0, 0],
      );
    } finally {
      await browser.viewport(VIEWPORTS[0] as (typeof VIEWPORTS)[number]);
    }
  });

  test("a selected gate column takes the quiet tone, not the coral, and its label the text colour", async () => {
    await browser.open(`${base}/p/orchard/pipeline`, "document.querySelector('.workflow-simple .is-gate')");
    await browser.evaluate(`document.querySelector('.workflow-simple .is-gate [data-action="stage-pick"]').click()`);
    const colours = await browser.evaluate<{ fill: string; label: string; tone: string; text: string }>(`(() => {
      const column = document.querySelector('.workflow-simple .is-gate .stage-col');
      const probe = document.createElement('span');
      document.body.append(probe);
      probe.style.color = 'var(--g3)';
      const tone = getComputedStyle(probe).color;
      probe.style.color = 'var(--text)';
      const text = getComputedStyle(probe).color;
      probe.remove();
      return {
        fill: getComputedStyle(column).backgroundColor,
        label: getComputedStyle(column.querySelector('.row-label')).color,
        tone,
        text,
      };
    })()`);
    assert.equal(colours.fill, colours.tone);
    assert.equal(colours.label, colours.text);
  });

  test("the lead says how many assets wait for you and how many run", async () => {
    await browser.open(`${base}/p/orchard/pipeline`, "document.querySelector('.workflow-simple [data-row]')");
    assert.match(
      await browser.evaluate<string>(`document.querySelector('.place-lead').textContent`),
      /^\d+ (asset waits|assets wait) for you\. \d+ (job is|jobs are) running\.$/,
    );
  });
});
