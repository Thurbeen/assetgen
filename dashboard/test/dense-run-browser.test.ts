import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { denseBatch } from "../../core/src/dense.ts";
import { addToQueue, readQueue } from "../../core/src/runner/queue.ts";
import { flatPng } from "../../core/test/references/pictures.ts";
import { makeWorld, until, type World } from "../../core/test/runner/support.ts";
import { Browser, findChromium } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const SECRET = "secret-for-dense-run-tests";
const RELEASE = `document.querySelector('.run [data-action="run-release"]')`;

describe("a held batch of dense shapes, in a browser", { skip: chromium ? false : "no Chromium found" }, () => {
  let world: World;
  let base: string;
  let server: ChildProcess;
  let browser: Browser;

  before(async () => {
    world = makeWorld();
    const root = join(world.store, "..");
    writeFileSync(
      join(world.store, "_pipeline", "settings.json"),
      JSON.stringify({ version: 2, rentals: { enabled: true, ceiling: 10, baseUrl: "http://127.0.0.1:9" } }),
    );
    const picture = await flatPng("#205080");
    const pin = { file: "references/lantern.png", sha256: createHash("sha256").update(picture).digest("hex") };
    mkdirSync(join(world.store, "lantern", "references"), { recursive: true });
    writeFileSync(join(world.store, "lantern", pin.file), picture);
    const batch = denseBatch(world.store, {
      project: "Fixture",
      pictures: [{ id: "lantern", kind: "prop", input: "picture.png", pin }],
      seeds: [1],
      models: ["trellis-2", "direct3d-v3"],
      resolution: 1536,
      triangles: 200_000,
      revision: "0123456789abcdef0123456789abcdef01234567",
    });
    addToQueue(world.store, batch, "the dense shapes", {
      reason: "a person releases it",
      at: new Date().toISOString(),
    });
    writeFileSync(join(root, "secret"), SECRET);
    writeFileSync(
      join(root, "dashboard.json"),
      JSON.stringify({
        title: "Fixture",
        fleet: { command: ["true"], access: { secret_file: join(root, "secret") }, audit: join(root, "audit.jsonl") },
      }),
    );
    ({ server, base } = await startDashboard(["--config", join(root, "dashboard.json"), "--store", world.store], {
      env: { ...world.env, XDG_STATE_HOME: join(root, "state") },
    }));
    browser = await Browser.launch(chromium as string);
    await browser.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `sessionStorage.setItem("thurcast-fleet-secret", ${JSON.stringify(SECRET)})`,
    });
  });

  after(async () => {
    await browser?.close();
    server?.kill();
  });

  test("Activity shows both models of the run and its Release, and Start a run then offers it at its price", async () => {
    await browser.open(`${base}/activity`, "document.querySelector('[data-run-asset]')");
    await browser.openRunAsset("lantern");
    await browser.until(RELEASE, "Release on the held run");
    await browser.evaluate(`document.querySelector('.run [data-action="toggle-run"]').click()`);
    await browser.until(`document.querySelector('.run .steps')`, "the steps of the run");
    const run = await browser.evaluate<string>(`${RELEASE}.closest('.run').textContent`);
    assert.match(run, /trellis-2-seed-1/i);
    assert.match(run, /direct3d-v3-seed-1/i);

    await browser.evaluate(`${RELEASE}.click()`);
    await until(() => readQueue(world.store)[0]?.state === "waiting", "the batch to be released");

    await browser.open(`${base}/pipeline`, `document.querySelector('[data-action="start-run"]')`);
    await browser.evaluate(`document.querySelector('[data-action="start-run"]').click()`);
    await browser.until(`document.querySelector('dialog[open].start-run .start-run-plan')`, "the Start a run plan");
    const dialog = await browser.evaluate<string>(`document.querySelector('dialog[open].start-run').textContent`);
    assert.match(dialog, /NVIDIA A40/);
    assert.match(dialog, /\$0\.26/);
  });
});
