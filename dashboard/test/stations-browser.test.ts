import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { addBatch, batch, cli, makeWorld, stage } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();

const writeJson = (path: string, data: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
};

describe("the stations of the Pipeline page", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let root: string;
  let base: string;
  let server: ChildProcess;
  let browser: Browser;

  before(async () => {
    root = mkdtempSync(join(tmpdir(), "thurcast-workflow-pipeline-"));
    const world = makeWorld();
    const sketched = [stage("preview"), stage("polish", { needs: ["preview"], placement: "cpu" })];
    assert.equal(addBatch(world, batch(world, "drafts", ["pear"], sketched)).code, 0);
    const made = [
      stage("draw", { params: { files: ["a.png"] } }),
      stage("sculpt", { needs: ["draw"], params: { files: ["a.glb"] } }),
    ];
    assert.equal(addBatch(world, batch(world, "models", ["plum"], made)).code, 0);
    assert.equal(cli(world, "run", "--batch", "models").code, 0);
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

  test("a station names its step and where it runs", async () => {
    await browser.open(`${base}/p/orchard/workflow`, "document.querySelector('.workflow-simple .station')");
    assert.deepEqual(
      await browser.evaluate<string[]>(
        `[...document.querySelectorAll('.station')].map((step) => step.querySelector('.row-label').textContent.trim() + ': ' + step.querySelector('.row-meta').textContent)`,
      ),
      ["preview: this machine", "polish: this machine's CPU", "draw: this machine", "sculpt: this machine"],
    );
  });

  test("a station wears the icon of what its step made, and a plain one before it made anything", async () => {
    await browser.open(`${base}/p/orchard/workflow`, "document.querySelector('.workflow-simple .station')");
    assert.deepEqual(
      await browser.evaluate<string[]>(
        `[...document.querySelectorAll('.station svg.stage-ic use')].map((use) => use.getAttribute('href'))`,
      ),
      ["#workflow", "#workflow", "#image", "#box"],
    );
  });
});
