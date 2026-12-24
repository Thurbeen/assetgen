import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { isHeld, runnerLockName } from "../../core/src/runner/lock.ts";
import { addBatch, until } from "../../core/test/runner/support.ts";
import {
  creations,
  enabled,
  rentalWorld,
  rentedBatch,
  startProvider,
  writeSettings,
} from "../../core/test/rental/support.ts";
import { Browser, findChromium } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const SECRET = "secret-for-wait-tests";
const NO_STOCK = {
  status: 400,
  detail:
    "There are no longer any instances available with the requested specifications. Please refresh and try again.",
};
const SHOWN = `document.querySelector('[data-batch-row="b1"]')`;

test("a run without a free GPU waits on the Activity page, survives a dashboard restart, and can be stopped", {
  skip: chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks",
}, async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t, { refuse_create: NO_STOCK });
  writeSettings(
    world,
    enabled(provider, { gpuRetrySeconds: 0.2, gpuWaitSeconds: 7200, prices: { "NVIDIA GeForce RTX 4090": 0.89 } }),
  );
  addBatch(world, rentedBatch("b1", ["anvil"]));
  const root = join(world.store, "..");
  writeFileSync(join(root, "secret"), SECRET);
  const config = join(root, "dashboard.json");
  writeFileSync(
    config,
    JSON.stringify({
      title: "Fixture",
      fleet: { command: [join(root, "bin", "fleet")], access: { secret_file: join(root, "secret") } },
    }),
  );
  const serve = () =>
    startDashboard(["--config", config, "--store", world.store], {
      env: { ...world.env, XDG_STATE_HOME: join(root, "state") },
    });
  let dashboard = await serve();
  t.after(() => dashboard.server.kill());
  const browser = await Browser.launch(chromium as string);
  t.after(() => browser.close());
  await browser.viewport({ name: "wide", width: 1440, height: 900, touch: false });
  await browser.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `sessionStorage.setItem("thurcast-fleet-secret", ${JSON.stringify(SECRET)})`,
  });
  const text = () => browser.evaluate<string>(`${SHOWN}?.textContent ?? ""`);
  const start = async () => {
    await browser.open(`${dashboard.base}/activity`, `document.querySelector('[data-action="start-run"]')`);
    await browser.evaluate(`document.querySelector('[data-action="start-run"]').click()`);
    await browser.until(`document.querySelector('dialog[open].start-run .start-run-wait')`, "the plan");
    const said = await browser.evaluate<string>(`document.querySelector('.start-run-wait').textContent`);
    await browser.evaluate(`document.querySelector('dialog[open].start-run button[value="ok"]').click()`);
    return said;
  };

  assert.match(await start(), /waits for one for up to 2\.0 h\. Waiting costs nothing/);
  await browser.until(`/when an NVIDIA GeForce RTX 4090 is free/.test(${SHOWN}?.textContent ?? "")`, "the wait");

  const stopped = new Promise((resolve) => dashboard.server.once("exit", resolve));
  dashboard.server.kill("SIGTERM");
  await stopped;
  assert.equal(isHeld(runnerLockName(world.store)), true);
  dashboard = await serve();
  await browser.open(`${dashboard.base}/activity`, SHOWN);
  assert.match(await text(), /waiting for a machine.*when an NVIDIA GeForce RTX 4090 is free/s);

  await browser.evaluate(`document.querySelector('[data-action="stop-waiting"]').click()`);
  await until(() => !isHeld(runnerLockName(world.store)), "the run to end");
  await browser.until(`/Not started/.test(${SHOWN}?.textContent ?? "")`, "the end of the wait");
  assert.match(await text(), /the wait was stopped/);
  assert.equal((await provider.state()).created.length, 0);

  await start();
  await browser.until(`/It starts by itself/.test(${SHOWN}?.textContent ?? "")`, "the second wait");
  const before = creations(await provider.state()).length;
  await until(async () => creations(await provider.state()).length > before, "another attempt");
  await provider.behave({ refuse_create: null });
  await browser.until(`!/It starts by itself/.test(${SHOWN}?.textContent ?? "")`, "the wait to leave the page");
  await until(() => !isHeld(runnerLockName(world.store)), "the run to end");
  assert.equal((await provider.state()).created.length, 1);
});
