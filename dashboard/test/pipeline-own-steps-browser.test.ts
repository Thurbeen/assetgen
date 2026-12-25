import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import {
  addBatch,
  batch,
  cli,
  fakeWorker,
  makeWorld,
  stage,
  tempDir,
  type World,
} from "../../core/test/runner/support.ts";
import { Browser, findChromium, VIEWPORTS } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();

type Row = { id: string; label: string; where: string; counts: Record<string, string> };

const ROWS = `[...document.querySelectorAll('.workflow-simple [data-row]')].map((row) => ({
  id: row.dataset.row,
  label: row.querySelector('.row-label').textContent.trim(),
  where: row.querySelector('.row-meta').textContent.trim(),
  counts: Object.fromEntries([...row.querySelectorAll('.row-counts [data-state]')].map((c) => [c.dataset.state, c.textContent.trim()])),
}))`;

describe("steps the project's pipeline does not list, in a browser", {
  skip: chromium ? false : "no Chromium found",
}, () => {
  let world: World;
  let base: string;
  let server: ChildProcess;
  let browser: Browser;

  before(async () => {
    world = makeWorld();
    const pictures = batch(
      world,
      "pictures",
      ["anvil", "barrel", { id: "crate", kind: "prop", params: { final: { fail: "out of memory" } } }],
      [stage("final", { params: { files: ["final.png"] } })],
    );
    assert.equal(addBatch(world, pictures).code, 0);
    const shapes = batch(
      world,
      "shapes",
      ["anvil", "barrel"],
      [stage("carve-seed-1", { params: { files: ["model.glb"] } })],
    );
    assert.equal(addBatch(world, shapes).code, 0);
    cli(world, "run");
    const rentable = {
      ...fakeWorker(world),
      rental: { image: "example/fake:1", gpu_type: "NVIDIA A40", port: 8188, startup_seconds: 60, seconds_per_job: 30 },
    };
    const rented = batch(
      world,
      "rented-shapes",
      ["anvil", "barrel"],
      [stage("mould-seed-1", { placement: "rented" })],
      {
        workers: { fake: rentable },
      },
    );
    writeFileSync(
      join(world.store, "_pipeline", "settings.json"),
      JSON.stringify({ version: 2, rentals: { enabled: true, ceiling: 10, baseUrl: "http://127.0.0.1:9" } }),
    );
    assert.equal(addBatch(world, rented).code, 0);
    const config = join(tempDir("dashboard-own-steps"), "dashboard.json");
    writeFileSync(config, JSON.stringify({ projects: [{ id: "demo", store: world.store }] }));
    ({ server, base } = await startDashboard(["--config", config]));
    browser = await Browser.launch(chromium as string);
  });

  after(() => {
    browser?.close();
    server?.kill();
  });

  for (const viewport of VIEWPORTS) {
    test(`each one is a row of its own, under its own name with its own counts (${viewport.width} wide)`, async () => {
      await browser.viewport(viewport);
      await browser.open(`${base}/p/demo/workflow`, "document.querySelector('.workflow-simple [data-row]')");
      const rows = await browser.evaluate<Row[]>(ROWS);
      const named = (label: string) => rows.find((row) => row.label === label);
      assert.deepEqual(
        named("final")?.counts,
        { failed: "1 failed", done: "2 done" },
        rows.map((row) => `${row.label}: ${JSON.stringify(row.counts)}`).join("; "),
      );
      assert.deepEqual(named("carve-seed-1")?.counts, { done: "2 done" });
      assert.deepEqual(named("mould-seed-1")?.counts, { queued: "2 queued" });
      assert.match(named("mould-seed-1")?.where ?? "", /rented/i);
      assert.doesNotMatch(named("carve-seed-1")?.where ?? "", /rented/i);
      assert.deepEqual(
        rows.slice(0, 4).map((row) => row.label),
        ["final", "carve-seed-1", "mould-seed-1", "Previews"],
        "the steps that ran come before the stages that are only planned",
      );
      const page = await browser.evaluate<string>("document.body.innerText");
      assert.doesNotMatch(page, /outside the pipeline/i);
    });
  }
});
