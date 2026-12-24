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
import {
  addBatch,
  batch,
  cli,
  cliStart,
  leaveARunningJob,
  stage,
  started,
  tempDir,
  until,
} from "../../core/test/runner/support.ts";
import { retopoBatch, FAKE_QUADWILD } from "../../core/test/stages/retopo-batch.ts";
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

const dear = { "NVIDIA GeForce RTX 4090": { secure: 500, community: 500 } };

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
    behaviour: { prices: dear },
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
    assert.match(await browser.evaluate<string>(textOf(held)), /b2.*1 job.*Release/s);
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

const rowOf = (name: string) => `document.querySelector('[data-batch-row="${name}"]')`;

test("a machine that starts is shown as running, and one that ended before its first job with its cost", {
  skip,
}, async (t) => {
  const { world, browser, open } = await activity(t, { never_start: true, prices: dear }, { ceiling: 100 });
  await open();
  const run = cliStart(world, "run");
  await browser.until(`/is starting/.test(${textOf(ROW)})`, "the machine that starts");
  assert.equal(await browser.evaluate(`${ROW}.dataset.standing`), "running");
  assert.equal(await browser.evaluate(`${ROW}.querySelector(".btn")`), null);
  run.child.kill("SIGTERM");
  await run.exited;
  await browser.until(`/No further job was done/.test(${textOf(ROW)})`, "the end");
  const text = await browser.evaluate<string>(textOf(ROW));
  assert.match(text, /cost \$\d+\.\d\d/);
  assert.doesNotMatch(text, /Nothing was charged|did not rent out/);
});

test("Release keeps the focus on its own batch", { skip }, async (t) => {
  const { world, browser, open } = await activity(t, {});
  addBatch(world, rentedBatch("b2", ["lantern"]));
  for (const name of ["b1", "b2"]) assert.equal(cli(world, "stop", "--batch", name, "--reason", "on hold").code, 0);
  await open();
  await browser.evaluate(`${ROW}.querySelector(".btn").focus()`);
  await browser.evaluate(`document.activeElement.click()`);
  await browser.until(`${ROW}?.dataset.standing === "ready to start"`, "the release");
  const focused = `document.activeElement.closest("[data-batch-row]")?.dataset.batchRow`;
  assert.equal(await browser.evaluate(focused), "b1");
  assert.equal(await browser.evaluate(`document.activeElement.dataset.action`), "start-run");
  assert.match(await browser.evaluate<string>(textOf(`document.getElementById("announce")`)), /b1: ready to start/);
});

test("each row offers only a step that can work", { skip }, async (t) => {
  const { world, browser, open } = await activity(t, {});
  assert.equal(cli(world, "stop", "--batch", "b1", "--reason", "on hold").code, 0);
  const half = join(tempDir("half"), "go");
  addBatch(world, batch(world, "half", ["bell"], [stage("train", { params: { hold_until_file: half } })]));
  await leaveARunningJob(world);
  assert.equal(cli(world, "stop", "--batch", "half", "--reason", "the card is needed").code, 0);
  addBatch(world, await retopoBatch("retopo", [process.execPath, FAKE_QUADWILD]));
  assert.equal(cli(world, "run", "--batch", "retopo").code, 0);
  addBatch(world, batch(world, "old", ["lamp"], [stage("concept")]));
  assert.equal(cli(world, "stop", "--batch", "old", "--reason", "replaced").code, 0);
  addBatch(world, batch(world, "new", ["lamp"], [stage("concept", { params: { colour: "blue" } })]));
  const go = join(tempDir("busy"), "go");
  addBatch(world, batch(world, "busy", ["crate"], [stage("train", { params: { hold_until_file: go } })]));
  const before = started(world).length;
  const run = cliStart(world, "run", "--batch", "busy");
  await until(() => started(world).length > before, "the run");
  await open();
  await browser.until(rowOf("busy"), "the rows");
  assert.match(await browser.evaluate<string>(textOf(rowOf("retopo"))), /check of .* did not pass.*Open /s);
  assert.equal(await browser.evaluate(rowOf("old")), null);
  assert.match(
    await browser.evaluate<string>(textOf(rowOf("half"))),
    /You can release it once the run that works now ends/,
  );
  assert.equal(await browser.evaluate(`${rowOf("half")}.querySelector(".btn")`), null);
  assert.match(await browser.evaluate<string>(textOf(ROW)), /Release/);
  writeFileSync(go, "");
  await run.exited;
});

test("a machine that could not be deleted is not shown as ended", { skip }, async (t) => {
  const { world, browser, open } = await activity(
    t,
    { never_start: true, refuse_delete: true },
    { startTimeoutSeconds: 1 },
  );
  cli(world, "run");
  await open();
  const text = await browser.evaluate<string>(textOf(ROW));
  assert.match(text, /A machine may still be up and billed/);
  assert.doesNotMatch(text, /cost|Nothing was charged|Try again/);
  assert.equal(await browser.evaluate(textOf(`${ROW}.querySelector(".btn")`)), "Open the rented machines");
});

test("a small cost is not shown as zero", { skip }, async (t) => {
  const { world, browser, open } = await activity(t, { never_start: true }, { startTimeoutSeconds: 1 });
  cli(world, "run");
  await open();
  const text = await browser.evaluate<string>(textOf(ROW));
  assert.match(text, /did not start in time, or was lost\. The machine that was started cost less than \$0\.01/);
});

test("a limit written in the batch is not blamed on the settings", { skip }, async (t) => {
  const { world, browser, open } = await activity(t, {});
  const spec = rentedBatch("b2", ["lantern"]);
  Object.assign(spec.workers["gpu"]?.rental ?? {}, { max_price_per_hour: 0.1 });
  addBatch(world, spec);
  cli(world, "run", "--batch", "b2");
  await open();
  assert.match(
    await browser.evaluate<string>(textOf(rowOf("b2"))),
    /limit written in this batch\..* unless the price falls\. Nothing was charged/,
  );
  assert.equal(await browser.evaluate(textOf(`${rowOf("b2")}.querySelector(".btn")`)), "Try again");
});

test("a batch queued behind another is not told to wait for the next run", { skip }, async (t) => {
  const { world, browser, open } = await activity(t, {});
  assert.equal(cli(world, "stop", "--batch", "b1", "--reason", "on hold").code, 0);
  const go = join(tempDir("first"), "go");
  addBatch(world, batch(world, "first", ["bell"], [stage("train", { params: { hold_until_file: go } })]));
  addBatch(world, batch(world, "second", ["lamp"], [stage("train")]));
  const run = cliStart(world, "run");
  await until(() => started(world).length === 1, "the first job");
  await open();
  assert.match(await browser.evaluate<string>(textOf(rowOf("second"))), /in this run or in the next one/);
  writeFileSync(go, "");
  await run.exited;
  assert.equal(started(world).length, 2);
});

test("a limit of the batch on one GPU type does not hide what the settings refuse on another", { skip }, async (t) => {
  const { world, browser, open } = await activity(
    t,
    {
      prices: { "NVIDIA GeForce RTX 4090": { secure: 5, community: 5 }, "NVIDIA A40": { secure: 0.4, community: 0.4 } },
    },
    { ceiling: 0.0001 },
  );
  const spec = rentedBatch("b2", ["lantern"]);
  Object.assign(spec.workers["gpu"]?.rental ?? {}, {
    max_price_per_hour: 1,
    fallback_gpus: [{ gpu_type: "NVIDIA A40" }],
  });
  assert.equal(addBatch(world, spec).code, 0);
  cli(world, "run", "--batch", "b2");
  await open();
  const text = await browser.evaluate<string>(textOf(rowOf("b2")));
  assert.match(text, /the batch allows/);
  assert.match(text, /over a spending limit/);
  assert.match(text, /Open the spending limits/);
});
