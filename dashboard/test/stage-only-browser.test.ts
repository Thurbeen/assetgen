import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { addBatch, batch, cli, makeWorld, stage, tempDir, type World } from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const POST_PROCESS = [
  stage("concept"),
  stage("shape", { needs: ["concept"] }),
  stage("retopo", { needs: ["shape"] }),
  stage("rig", { needs: ["retopo"] }),
];

const queueEntry = (world: World, name: string) => {
  try {
    return JSON.parse(readFileSync(join(world.store, "_pipeline", "queue", `${name}.json`), "utf8")) as {
      state: string;
      batch: { stop_after?: string };
    };
  } catch {
    return undefined;
  }
};

async function eventually(condition: () => boolean, what: string) {
  for (let i = 0; i < 100; i++) {
    if (condition()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`timed out waiting for ${what}`);
}

describe("run only this stage and stop after shape in the browser", {
  skip: findChromium() ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, () => {
  let world: World;
  let base: string;
  let server: ChildProcess;
  let browser: Browser;

  const snapshot = async (name: string) => {
    const folder = process.env.STAGE_ONLY_SCREENSHOTS;
    if (!folder) return;
    const { data } = (await browser.send("Page.captureScreenshot", { format: "png" })) as { data: string };
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${name}.png`), Buffer.from(data, "base64"));
  };

  before(async () => {
    world = makeWorld();
    assert.equal(addBatch(world, batch(world, "props-1", ["lantern"], POST_PROCESS, { stop_after: "shape" })).code, 0);
    cli(world, "run");
    assert.equal(addBatch(world, batch(world, "props-2", ["kettle"], POST_PROCESS)).code, 0);
    const config = join(tempDir("dashboard-stage-only"), "dashboard.json");
    writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", store: world.store }] }));
    ({ server, base } = await startDashboard(["--config", config]));
    browser = await Browser.launch(findChromium() as string);
    await browser.viewport(VIEWPORTS[0]);
  });

  after(async () => {
    await browser?.close();
    server?.kill();
  });

  test("a step that cannot run is blocked, with its reason beside it", async () => {
    await browser.open(`${base}/p/demo/pipeline`, `document.querySelector('[data-step-name="rig"]')`);
    const rigText = `document.querySelector('[data-step-name="rig"]').textContent`;
    await browser.until(`${rigText}.includes("stopped after")`, "the reason beside the blocked step");
    const rig = await browser.evaluate<string>(rigText);
    assert.match(rig, /blocked/);
    assert.match(rig, /stopped after shape/);
    await snapshot("path-blocked");
  });

  test("run only this stage asks with its estimate, then queues that stage of that asset alone", async () => {
    const button = `[data-step="retopo"] [data-action="stage-only"][data-asset="lantern"]`;
    await browser.open(`${base}/p/demo/assets?asset=lantern&stage=finish`, `document.querySelector('${button}')`);
    await browser.evaluate(`document.querySelector('${button}').click()`);
    await browser.until(`document.querySelector('dialog[open] [data-estimate]')`, "the confirm dialog's estimate");
    assert.match(await browser.evaluate<string>(`document.querySelector('dialog[open] h3').textContent`), /Retopo/);
    assert.equal(queueEntry(world, "props-1.lantern.retopo"), undefined, "nothing is queued before the confirm");
    await browser.confirm("run only retopo");
    await eventually(() => queueEntry(world, "props-1.lantern.retopo") !== undefined, "the stage to be queued");
  });

  test("the Runs page stops a batch after shape and releases a held one", async () => {
    await browser.open(`${base}/p/demo/runs`, "document.querySelector('[data-run-asset]')");
    await browser.openRunAsset("kettle");
    await browser.openRunAsset("lantern");
    const stopAfter = `[data-run="kettle|props-2"] [data-action="run-stop-after"]`;
    await browser.until(`document.querySelector('${stopAfter}')`, "the stop-after-shape button");
    await browser.evaluate(`document.querySelector('${stopAfter}').click()`);
    await eventually(() => queueEntry(world, "props-2")?.batch.stop_after === "shape", "props-2 to stop after shape");
    const cancel = `[data-run="kettle|props-2"] [data-action="run-release"]`;
    await browser.until(`document.querySelector('${cancel}')`, "the button that cancels the hold");
    assert.match(
      await browser.evaluate<string>(`document.querySelector('[data-run="kettle|props-2"] .run-actions').textContent`),
      /Stops after shape/,
    );

    const release = `[data-run="lantern|props-1"] [data-action="run-release"]`;
    await browser.until(`document.querySelector('${release}')`, "the release button");
    await snapshot("runs-release");
    await browser.evaluate(`document.querySelector('${release}').click()`);
    await eventually(() => queueEntry(world, "props-1")?.state === "waiting", "props-1 to be released");
  });
});
