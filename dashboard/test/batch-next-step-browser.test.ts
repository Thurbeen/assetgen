import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readWaits } from "../../core/src/rental/waiting.ts";
import { isHeld, runnerLockName } from "../../core/src/runner/lock.ts";
import {
  enabled,
  type RentalSettings,
  rentalWorld,
  rentedBatch,
  sayTheMachinesEndedAnHourAgo,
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
const rowOf = (name: string) => `document.querySelector('[data-batch-row="${name}"]')`;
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

const FALLBACK = "NVIDIA A40";
const usual = { refuse_create: null, prices: { "NVIDIA GeForce RTX 4090": { secure: 0.89, community: 0.5 } } };

type RefusedCase = {
  name: string;
  behaviour: object;
  rental?: object;
  agentCap?: number;
  says: RegExp;
  next: string;
};

const REFUSED: RefusedCase[] = [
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
  {
    name: "over the price in the batch",
    behaviour: {},
    rental: { max_price_per_hour: 0.1 },
    says: /limit written in this batch\..* unless the price falls\. Nothing was charged/,
    next: "Try again",
  },
  {
    name: "one type over the price in the batch, the other over the ceiling",
    behaviour: {
      prices: {
        "NVIDIA GeForce RTX 4090": { secure: 500, community: 500 },
        [FALLBACK]: { secure: 300, community: 300 },
      },
    },
    rental: { max_price_per_hour: 400, fallback_gpus: [{ gpu_type: FALLBACK }] },
    says: /over a spending limit.*the batch allows/s,
    next: "Open the spending limits",
  },
  ...[
    { name: "an agent's run over the agent cap", behaviour: {} },
    {
      name: "one type over the ceiling, the other over the agent cap",
      behaviour: {
        prices: {
          "NVIDIA GeForce RTX 4090": { secure: 500, community: 500 },
          [FALLBACK]: { secure: 0.4, community: 0.4 },
        },
      },
      rental: { fallback_gpus: [{ gpu_type: FALLBACK }] },
    },
  ].map((each) => ({
    ...each,
    agentCap: 0,
    says: /an agent started this run, and it was not allowed to rent\. Nothing was charged.*may not rent this/s,
    next: "Start it yourself",
  })),
];

test("a refused start says why on the batch, with one next step", { skip }, async (t) => {
  const noStock = refusal(400, "There are no longer any instances available with the requested specifications.");
  const { world, provider, browser, open, start, shot } = await activity(t, noStock, { gpuWaitSeconds: 1 });
  const rowSays = async (name: string, says: RegExp, next: string) => {
    const row = rowOf(name);
    const text = await browser.evaluate<string>(textOf(row));
    assert.match(text, says);
    assert.match(text, /Tried \d+ times?, last at/);
    assert.deepEqual(
      await browser.evaluate(`[...${row}.querySelectorAll(".btn")].map((button) => button.textContent)`),
      [next],
    );
  };
  await open();
  await start();
  await until(() => readWaits(world.store).some((wait) => wait.ended !== undefined), "the run to be refused");
  await until(() => !isHeld(runnerLockName(world.store)), "the run to end");
  await browser.until(`/Not started/.test(${textOf(ROW)})`, "the refusal");
  await browser.until(`${ROW}.querySelector(".btn")`, "the next step");
  await rowSays("b1", /RunPod did not have an NVIDIA GeForce RTX 4090 free\. Nothing was charged/, "Try again");
  await shot("refused-no-stock");
  for (const [index, { name, behaviour, rental, agentCap, says, next }] of REFUSED.entries()) {
    await t.test(name, async () => {
      if (agentCap !== undefined) writeSettings(world, enabled(provider, { ceiling: 1, agentCap }));
      const spec = rentedBatch(`refused-${index}`, [`lamp-${index}`]);
      Object.assign(spec.workers["gpu"]?.rental ?? {}, rental ?? {});
      assert.equal(addBatch(world, spec).code, 0);
      await provider.behave({ ...usual, ...behaviour });
      assert.equal(cli(world, "run", "--batch", spec.name).code, 1);
      await open();
      await rowSays(spec.name, says, next);
    });
  }
});

for (const size of sizes)
  test(`a batch on hold is released from the row, which keeps the focus, and from the start dialog, ${size.name}`, {
    skip,
  }, async (t) => {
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
    const focused = `document.activeElement.closest("[data-batch-row]")?.dataset.batchRow`;
    assert.equal(await browser.evaluate(focused), "b1");
    assert.equal(await browser.evaluate(`document.activeElement.dataset.action`), "start-run");
    const announced = await browser.evaluate<string>(textOf(`document.getElementById("announce")`));
    assert.match(announced, /b1: ready to start/);
    await browser.evaluate(`${ROW}.querySelector('[data-action="start-run"]').click()`);
    const held = `document.querySelector('dialog[open] .start-run-held')`;
    await browser.until(held, "the held batches");
    await shot(`dialog-${size.name}`);
    assert.match(await browser.evaluate<string>(textOf(held)), /b2.*1 job.*Release/s);
    await browser.evaluate(`${held}.querySelector("button").click()`);
    const rented = `document.querySelector('dialog[open] .start-run-rented')`;
    await browser.until(rented, "both released batches, each with its own start");
    assert.match(await browser.evaluate<string>(textOf(rented)), /Shape for anvil.*Shape for lantern/s);
    await shot(`rented-${size.name}`);
    const wider = await browser.evaluate<boolean>(`document.documentElement.scrollWidth > innerWidth`);
    assert.equal(wider, false);
    await browser.evaluate(`${rented}.querySelector('[data-batch="b1"]').click()`);
    await browser.until(`document.querySelector('dialog[open] .start-run-estimate')`, "the plan of one batch");
    assert.match(
      await browser.evaluate<string>(textOf(`document.querySelector('dialog[open] .start-run-queue')`)),
      /1 job of 1 batch can start now/,
    );
    await browser.evaluate(`document.querySelector('dialog[open].start-run button[value="ok"]').click()`);
    await browser.until(`!${ROW}`, "the named batch to end");
    assert.ok(await browser.evaluate(`Boolean(${rowOf("b2")})`), "the other batch still waits");
  });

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

test("a batch cut short says why also while another run works", { skip }, async (t) => {
  const { world, browser, open } = await activity(t, { never_finish: true });
  const first = cliStart(world, "run");
  await open();
  await browser.until(`${ROW}.dataset.standing === "running"`, "the rented step to run");
  first.child.kill("SIGKILL");
  await first.exited;
  assert.equal(cli(world, "rentals", "watchdog").code, 0);
  sayTheMachinesEndedAnHourAgo(world);
  const release = join(tempDir("other"), "go");
  addBatch(world, batch(world, "other", ["bell"], [stage("train", { params: { hold_until_file: release } })]));
  const second = cliStart(world, "run", "--batch", "other");
  try {
    await browser.until(`${rowOf("other")}?.dataset.standing === "running"`, "the other batch to run");
    const text = await browser.evaluate<string>(textOf(ROW));
    assert.match(text, /ready to start.*its rented machine is deleted.*Start it once the run that works now ends/s);
  } finally {
    writeFileSync(release, "");
    await second.exited;
  }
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
  addBatch(world, batch(world, "behind", ["stool"], [stage("train")]));
  const before = started(world).length;
  const run = cliStart(world, "run", "--batch", "busy");
  await until(() => started(world).length > before, "the run");
  await open();
  await browser.until(rowOf("busy"), "the rows");
  assert.match(await browser.evaluate<string>(textOf(rowOf("retopo"))), /check of .* did not pass.*Open /s);
  assert.equal(await browser.evaluate(rowOf("old")), null);
  assert.match(
    await browser.evaluate<string>(textOf(rowOf("behind"))),
    /If that run does not take it, start it once that run ends/,
  );
  assert.match(
    await browser.evaluate<string>(textOf(rowOf("half"))),
    /You can release it once the run that works now ends/,
  );
  assert.equal(await browser.evaluate(`${rowOf("half")}.querySelector(".btn")`), null);
  assert.match(await browser.evaluate<string>(textOf(ROW)), /Release/);
  writeFileSync(go, "");
  await run.exited;
});

test("a machine that could not be deleted is not shown as ended until it is deleted, then with its small cost", {
  skip,
}, async (t) => {
  const { world, provider, browser, open } = await activity(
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
  await provider.behave({ refuse_delete: false });
  assert.equal(cli(world, "rentals", "watchdog").code, 0);
  await open();
  assert.match(
    await browser.evaluate<string>(textOf(ROW)),
    /did not start in time, or was lost\. The machine that was started cost less than \$0\.01.*Try again/s,
  );
});
