import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { addBatch, batch, cli, makeWorld, stage, tempDir, type World } from "../../core/test/runner/support.ts";
import { Browser, findChromium, openGraph, VIEWPORTS } from "./browser.ts";

const SERVER = join(import.meta.dirname, "..", "src", "server.ts");
const POST_PROCESS = [
  stage("concept"),
  stage("shape", { needs: ["concept"] }),
  stage("retopo", { needs: ["shape"] }),
  stage("rig", { needs: ["retopo"] }),
];

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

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

describe("run only this stage, stop after shape and greyed stages in the browser", {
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
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    server = spawn(process.execPath, [SERVER, "--config", config, "--port", String(port)], {
      stdio: process.env.DASHBOARD_TEST_LOG ? "inherit" : "ignore",
    });
    for (let i = 0; ; i++) {
      try {
        await fetch(`${base}/api/projects`);
        break;
      } catch {
        if (i === 100) throw new Error("the dashboard never answered");
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    browser = await Browser.launch(findChromium() as string);
    await browser.viewport(VIEWPORTS[0]);
  });

  after(async () => {
    await browser?.close();
    server?.kill();
  });

  test("a stage that cannot run is greyed with its reason on the graph and on its row", async () => {
    await openGraph(browser, `${base}/p/demo/workflow`);
    const rig = await browser.evaluate<{ greyed: boolean; reason: string; shown: boolean }>(`(() => {
      const node = document.querySelector('[data-node="rig"]');
      const reason = node.querySelector('.node-reason');
      return { greyed: node.classList.contains('greyed'), reason: reason?.textContent ?? '', shown: reason ? getComputedStyle(reason).display !== 'none' : false };
    })()`);
    assert.equal(rig.greyed, true);
    assert.equal(rig.shown, true);
    assert.match(rig.reason, /^Blocked: stopped after shape/);
    assert.equal(
      await browser.evaluate<boolean>(`document.querySelector('[data-node="concept"]').classList.contains('greyed')`),
      false,
    );
    await snapshot("graph-greyed");

    await browser.evaluate(`document.querySelector('[data-action="workflow-simple"]').click()`);
    await browser.until("document.querySelector('[data-row]')", "the stage rows");
    const row = await browser.evaluate<boolean>(
      `[...document.querySelectorAll('[data-row].greyed .row-reason')].some((r) => /stopped after shape/.test(r.textContent))`,
    );
    assert.equal(row, true, "a greyed row says why");
  });

  test("run only this stage asks with its estimate, then queues that stage of that asset alone", async () => {
    await openGraph(browser, `${base}/p/demo/workflow`);
    await browser.evaluate(
      `document.querySelector('[data-node="rig"]').dispatchEvent(new MouseEvent('click', { bubbles: true }))`,
    );
    const rigButton = `.graph-panel [data-asset="lantern"] [data-action="stage-only"]`;
    await browser.until(`document.querySelector('${rigButton}')`, "the run-only button of rig");
    assert.deepEqual(
      await browser.evaluate(
        `[document.querySelector('${rigButton}').disabled, document.querySelector('${rigButton}').title]`,
      ),
      [true, "stopped after shape"],
    );

    await browser.evaluate(
      `document.querySelector('[data-node="retopo"]').dispatchEvent(new MouseEvent('click', { bubbles: true }))`,
    );
    const button = `.graph-panel[data-panel="retopo"] [data-asset="lantern"] [data-action="stage-only"]`;
    await browser.until(`document.querySelector('${button}')`, "the run-only button of retopo");
    assert.equal(await browser.evaluate(`document.querySelector('${button}').disabled`), false);
    await snapshot("panel-run-only");
    await browser.evaluate(`document.querySelector('${button}').click()`);
    await browser.until(`document.querySelector('dialog[open] [data-estimate]')`, "the confirm dialog's estimate");
    assert.match(await browser.evaluate<string>(`document.querySelector('dialog[open] h3').textContent`), /retopo/);
    assert.equal(queueEntry(world, "props-1.lantern.retopo"), undefined, "nothing is queued before the confirm");
    await browser.confirm("run only retopo");
    await eventually(() => queueEntry(world, "props-1.lantern.retopo") !== undefined, "the stage to be queued");
  });

  test("the Runs page stops a batch after shape and releases a held one", async () => {
    await browser.open(`${base}/p/demo/runs`, "document.querySelector('[data-run]')");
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
