import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { savedPipelineFile } from "../../core/test/saved-pipeline.ts";
import { Browser, findChromium, type Viewport } from "./browser.ts";
import { type RunningDashboard, startDashboard } from "./dashboard-server.ts";
import { storeWithASavedPipeline } from "./old-pipeline-store.ts";

const chromium = findChromium();
const SIZES: Viewport[] = [
  { name: "1280", width: 1280, height: 800, touch: false },
  { name: "390", width: 390, height: 844, touch: true },
];
const OLD_ADDRESSES = [
  "/settings/pipeline",
  "/settings/pipeline?tab=fields",
  "/settings/step-kinds",
  "/settings/compute",
  "/settings/gates",
  "/settings/storage",
  "/settings/limits",
  "/settings#gates",
  "/settings#limits",
];
const GONE = "The stages editor is gone: a step is what ran. Open an asset to see its steps.";
const FALSE_WORDS =
  /Edit stages|waiting for an agent|agent decides|pipeline version|stages? editor(?! is gone)|next in the recipe|Who decides/i;
const PLACES = ["ideas", "pipeline", "review", "assets", "activity"];

describe("the stages editor is gone from the pages", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let at: ReturnType<typeof storeWithASavedPipeline>;
  let dashboard: RunningDashboard;
  let browser: Browser;
  let project: string;

  before(async () => {
    at = storeWithASavedPipeline();
    dashboard = await startDashboard(["--config", at.config]);
    project = `${dashboard.base}/p/demo`;
    browser = await Browser.launch(chromium as string);
  });
  after(async () => {
    await browser?.close();
    dashboard?.server.kill();
  });

  const words = () => browser.evaluate<string>("document.body.innerText");
  const isWide = () => browser.evaluate<boolean>("document.documentElement.scrollWidth > innerWidth");

  for (const size of SIZES) {
    test(`an old address of the editor opens the Pipeline page with one plain line (${size.name})`, async () => {
      await browser.viewport(size);
      for (const address of OLD_ADDRESSES) {
        await browser.open(
          `${project}${address}`,
          "document.querySelector('.editor-gone') && document.querySelector('.station')",
        );
        const shown = await browser.evaluate<{ path: string; line: string; link: string }>(`({
          path: location.pathname,
          line: document.querySelector('.editor-gone').textContent.trim(),
          link: document.querySelector('.editor-gone a').getAttribute('href'),
        })`);
        assert.deepEqual(shown, { path: "/p/demo/pipeline", line: GONE, link: "/p/demo/assets" }, address);
        assert.equal(await isWide(), false, address);
      }
    });

    test(`a step opens a panel of what ran, with nothing to choose or save (${size.name})`, async () => {
      await browser.viewport(size);
      await browser.open(`${project}/pipeline`, "document.querySelector('.station')");
      assert.equal(await browser.evaluate("document.querySelector('.editor-gone')"), null);
      const labels = `[...document.querySelectorAll('.station .row-label')].map((label) => label.textContent.trim())`;
      assert.deepEqual(await browser.evaluate<string[]>(labels), ["concept", "shape", "weld", "engrave"]);
      await browser.evaluate(`document.querySelector('[data-row="concept"] [data-action="stage-pick"]').click()`);
      await browser.until("document.querySelector('.stage-panel .stage-here a.btn')?.href", "the list of the step");
      const panel = await browser.evaluate<{ title: string; controls: number; text: string }>(`(() => {
        const panel = document.querySelector('.stage-panel');
        return {
          title: panel.querySelector('h2').textContent,
          controls: panel.querySelectorAll('select, input, textarea').length,
          text: panel.innerText,
        };
      })()`);
      assert.deepEqual([panel.title, panel.controls], ["concept", 0]);
      assert.match(panel.text, /Where it ran\s+this machine/i);
      assert.doesNotMatch(panel.text, /save/i);
      assert.equal(await isWide(), false);
    });
  }

  test("the menu and the Settings pages hold no dead link and no false word", async () => {
    await browser.viewport(SIZES[0] as Viewport);
    const seen = new Set<string>();
    const left = [...PLACES, "settings"].map((place) => `/p/demo/${place}`);
    for (let path = left.shift(); path; path = left.shift()) {
      if (seen.has(path)) continue;
      seen.add(path);
      const answered = await fetch(`${dashboard.base}${path}`);
      assert.equal(answered.status, 200, path);
      await browser.open(`${dashboard.base}${path}`, "document.querySelector('main')?.innerText.trim()");
      assert.doesNotMatch(await words(), FALSE_WORDS, path);
      left.push(
        ...(await browser.evaluate<string[]>(
          `[...document.querySelectorAll('#side a[href], .settings-nav a[href]')].map((a) => new URL(a.href).pathname).filter((path) => path.startsWith('/p/demo/'))`,
        )),
      );
    }
    assert.ok(
      [...seen].some((path) => path.startsWith("/p/demo/settings/")),
      [...seen].join(", "),
    );
    assert.ok(!seen.has("/p/demo/settings/pipeline"));
    assert.equal(readFileSync(savedPipelineFile(at.world.store), "utf8"), at.saved);
  });

  test("an empty store shows its empty state, not fixed stages", async () => {
    await browser.viewport(SIZES[0] as Viewport);
    await browser.open(`${dashboard.base}/p/empty/pipeline`, "document.querySelector('.pipeline-body')");
    assert.equal(await browser.evaluate<number>("document.querySelectorAll('.station').length"), 0);
    assert.match(await words(), /No run is in the queue yet\./);
  });
});
