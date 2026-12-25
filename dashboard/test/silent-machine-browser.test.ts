import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { enabled, rentalWorld, rentedBatch, startProvider, writeSettings } from "../../core/test/rental/support.ts";
import { addBatch, cliStartWith, tempDir } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const REASONS = `[...document.querySelectorAll('[data-row="batch-b"] .row-reason')].map((r) => r.textContent.trim()).join()`;
const PLACE = `document.querySelector('[data-row="batch-b"] .row-meta').textContent`;
const SHOWN_WITHIN_MS = 30_000;
const SAYS_SO = "/No answer from the machine since \\d\\d:\\d\\d( [AP]M)?$/";
const IS_CUT_SHORT = `[...document.querySelectorAll('[data-row="batch-b"] .row-reason')].some((r) => r.scrollHeight > r.clientHeight || r.scrollWidth > r.clientWidth)`;

test("the Pipeline page, left open, says since when the machine gives no answer and stops saying so after", {
  skip: findChromium() ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t, { silent_questions: 100 });
  writeSettings(world, enabled(provider));
  assert.equal(addBatch(world, rentedBatch("b1", ["anvil"], { sleep_ms: 60_000 })).code, 0);
  const config = join(tempDir("dashboard-silent"), "dashboard.json");
  writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", store: world.store }] }));
  const { server, base } = await startDashboard(["--config", config]);
  t.after(() => server.kill());
  const browser = await Browser.launch(findChromium() as string);
  t.after(() => browser.close());
  await browser.viewport(VIEWPORTS[0]);
  await browser.open(`${base}/p/demo/workflow`, `document.querySelector('[data-row="batch-b"]')`);
  assert.equal(await browser.evaluate(REASONS), "");

  const runner = cliStartWith(world, { THURCAST_REQUEST_TIMEOUT_MS: "9000" }, "run");
  try {
    await browser.until(`${SAYS_SO}.test(${REASONS})`, "the silence on the row", SHOWN_WITHIN_MS);
    assert.equal(await browser.evaluate(IS_CUT_SHORT), false);
    assert.match(await browser.evaluate<string>(PLACE), /rented GPU$/);
    const folder = process.env.SILENT_MACHINE_SCREENSHOTS;
    if (folder) {
      const { data } = (await browser.send("Page.captureScreenshot", { format: "png" })) as { data: string };
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "silent.png"), Buffer.from(data, "base64"));
    }
    await provider.behave({ silent_questions: 0 });
    await browser.until(`${REASONS} === ""`, "the row without the silence", SHOWN_WITHIN_MS);
  } finally {
    runner.child.kill("SIGINT");
    await runner.exited;
  }
});
