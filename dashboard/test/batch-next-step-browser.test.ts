import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { isHeld, runnerLockName } from "../../core/src/runner/lock.ts";
import {
  enabled,
  type RentalSettings,
  rentalWorld,
  rentedBatch,
  startProvider,
  writeSettings,
} from "../../core/test/rental/support.ts";
import { addBatch, cli, until } from "../../core/test/runner/support.ts";
import { Browser, findChromium } from "./browser.ts";
import { startDashboard } from "./dashboard-server.ts";

const chromium = findChromium();
const skip = chromium ? false : "no Chromium found: set CHROME_BIN to run the browser checks";
const SECRET = "secret-for-batch-tests";
const ROW = `document.querySelector('[data-batch-row="b1"]')`;
const textOf = (query: string) => `(${query}?.textContent ?? "")`;
const refusal = (status: number, detail: string) => ({ refuse_create: { status, detail } });

const sizes = [
  { name: "wide", width: 1440, height: 900, touch: false },
  { name: "phone", width: 390, height: 844, touch: true },
];

async function activity(t: TestContext, behaviour: object, settings: RentalSettings = {}, size = sizes[0]) {
  const world = rentalWorld();
  const provider = await startProvider(t, behaviour);
  writeSettings(
    world,
    enabled(provider, { ceiling: 1, gpuRetrySeconds: 0.2, prices: { "NVIDIA GeForce RTX 4090": 0.89 }, ...settings }),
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
  const dashboard = await startDashboard(["--config", config, "--store", world.store], {
    env: { ...world.env, XDG_STATE_HOME: join(root, "state") },
  });
  t.after(() => dashboard.server.kill());
  const browser = await Browser.launch(chromium as string);
  t.after(() => browser.close());
  await browser.viewport(size ?? { name: "wide", width: 1440, height: 900, touch: false });
  await browser.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `sessionStorage.setItem("thurcast-fleet-secret", ${JSON.stringify(SECRET)})`,
  });
  const open = () => browser.open(`${dashboard.base}/activity`, ROW);
  const start = async () => {
    await browser.evaluate(`document.querySelector('[data-action="start-run"]').click()`);
    await browser.until(`document.querySelector('dialog[open].start-run button[value="ok"]')`, "the plan");
    await browser.evaluate(`document.querySelector('dialog[open].start-run button[value="ok"]').click()`);
  };
  const shot = async (name: string) => {
    const folder = process.env["THURCAST_TEST_SHOTS"];
    if (!folder) return;
    mkdirSync(folder, { recursive: true });
    const { data } = (await browser.send("Page.captureScreenshot", { format: "png" })) as { data: string };
    writeFileSync(join(folder, `${name}.png`), Buffer.from(data, "base64"));
  };
  return { world, provider, browser, open, start, shot };
}

const REFUSED = [
  {
    name: "no stock",
    behaviour: refusal(400, "There are no longer any instances available with the requested specifications."),
    says: /RunPod did not have an NVIDIA GeForce RTX 4090 free\. Nothing was charged/,
    next: "Try again",
  },
  {
    name: "a machine too small",
    behaviour: refusal(500, "This machine does not have the resources to deploy your pod."),
    says: /RunPod did not have an NVIDIA GeForce RTX 4090 free/,
    next: "Try again",
  },
  {
    name: "a permission is missing",
    behaviour: refusal(403, "this token may not create pods"),
    says: /not allowed to do this/,
    next: "Open the rental keys",
  },
  {
    name: "the key is rejected",
    behaviour: refusal(401, "missing or invalid API key"),
    says: /a key is missing, or is not allowed/,
    next: "Open the rental keys",
  },
  {
    name: "over the ceiling",
    behaviour: { prices: { "NVIDIA GeForce RTX 4090": { secure: 500, community: 500 } } },
    says: /over a spending limit\. Nothing was charged/,
    next: "Open the spending limits",
  },
];

for (const { name, behaviour, says, next } of REFUSED)
  test(`a start refused for ${name} says so on the batch, with one next step`, { skip }, async (t) => {
    const { world, browser, open, start, shot } = await activity(t, behaviour, { gpuWaitSeconds: 1 });
    await open();
    await start();
    await browser.until(`/Not started/.test(${textOf(ROW)})`, "the refusal");
    await until(() => !isHeld(runnerLockName(world.store)), "the run to end");
    await browser.until(`${ROW}.querySelector(".btn")`, "the next step");
    const text = await browser.evaluate<string>(textOf(ROW));
    assert.match(text, says);
    assert.match(text, /Tried \d+ times?, last at/);
    const steps = await browser.evaluate<string[]>(
      `[...${ROW}.querySelectorAll(".btn")].map((button) => button.textContent)`,
    );
    assert.deepEqual(steps, [next]);
    await shot(`refused-${name.replaceAll(" ", "-")}`);
  });

for (const size of sizes)
  test(`a batch on hold is released from the row and from the start dialog, ${size.name}`, { skip }, async (t) => {
    const { world, browser, open, shot } = await activity(t, {}, {}, size);
    addBatch(world, rentedBatch("b2", ["lantern"]));
    for (const batch of ["b1", "b2"])
      assert.equal(cli(world, "stop", "--batch", batch, "--reason", "a person releases it").code, 0);
    await open();
    assert.equal(await browser.evaluate(`${ROW}.dataset.standing`), "stopped");
    await shot(`on-hold-${size.name}`);
    await browser.evaluate(`${ROW}.querySelector('[data-action="run-release"]').focus()`);
    await browser.evaluate(`document.activeElement.click()`);
    await browser.until(`${ROW}?.dataset.standing === "ready to start"`, "the release");
    assert.match(await browser.evaluate<string>(textOf(ROW)), /ready to start.*Start a run/s);
    await browser.evaluate(`${ROW}.querySelector('[data-action="start-run"]').click()`);
    const held = `document.querySelector('dialog[open] .start-run-held')`;
    await browser.until(held, "the held batches");
    await shot(`dialog-${size.name}`);
    assert.match(await browser.evaluate<string>(textOf(held)), /b2.*1 asset.*Release/s);
    await browser.evaluate(`${held}.querySelector("button").click()`);
    await browser.until(`document.querySelector('dialog[open].start-run') && !${held}`, "the plan with both");
    assert.match(
      await browser.evaluate<string>(textOf(`document.querySelector('dialog[open] .start-run-queue')`)),
      /2 batches in the queue/,
    );
    const wider = await browser.evaluate<boolean>(`document.documentElement.scrollWidth > innerWidth`);
    assert.equal(wider, false);
    await browser.evaluate(`document.querySelector('dialog[open].start-run button[value="ok"]').click()`);
    await browser.until(`!${ROW}`, "both batches to end");
  });
