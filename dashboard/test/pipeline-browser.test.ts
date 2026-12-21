import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { Browser, findChromium, VIEWPORTS } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();

const writeJson = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

const STAGE_IDS = `[...document.querySelectorAll('.pl-row')].map((row) => row.dataset.stage)`;

describe("the pipeline editor in a browser", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let root: string;
  let base: string;
  let server: ChildProcess;
  let browser: Browser;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "assetsmith-pipeline-browser-"));
    writeJson(join(root, "lantern-store", "moss-lamp", "manifest.json"), {});
    const config = join(root, "config", "dashboard.json");
    writeJson(config, {
      title: "Fixture",
      projects: [{ id: "lantern", name: "Lantern", store: join(root, "lantern-store") }],
    });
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

  test("an id another stage already has is refused, so the editor never acts on the wrong stage", async () => {
    await browser.open(`${base}/p/lantern/settings/pipeline`, "document.querySelector('.pl-row')");
    const before = await browser.evaluate<string[]>(STAGE_IDS);
    await browser.evaluate(`(() => {
      document.querySelector('.pl-row[data-stage="gate-2"] [data-action="pipeline-select"]').click();
      const id = document.querySelector('[data-pipeline-field="id"]');
      id.value = "cutout";
      id.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    assert.deepEqual(await browser.evaluate<string[]>(STAGE_IDS), before);
    assert.equal(
      await browser.evaluate<string>(`document.querySelector('[data-pipeline-field="id"]').value`),
      "gate-2",
    );
  });
});
