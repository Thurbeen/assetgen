import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { StepsReport } from "../../src/steps.ts";
import { stepsReport } from "../../src/steps.ts";
import { addBatch, cli, cliJson, cliStart, until, type World } from "../runner/support.ts";
import type { RunReport } from "../../src/runner/runner.ts";
import {
  creations,
  enabled,
  instanceRecords,
  type Provider,
  RTX_4090,
  rentalWorld,
  rentedBatch,
  type RentalSettings,
  startProvider,
  writeSettings,
} from "./support.ts";

const NO_STOCK = {
  status: 400,
  detail:
    "There are no longer any instances available with the requested specifications. Please refresh and try again.",
};
const SOON: RentalSettings = { gpuRetrySeconds: 0.05 };

async function withoutStock(t: TestContext, more: RentalSettings = {}) {
  const world = rentalWorld();
  const provider = await startProvider(t, { refuse_create: NO_STOCK });
  writeSettings(world, enabled(provider, { ...SOON, ...more }));
  addBatch(world, rentedBatch("b1", ["anvil"]));
  return { world, provider };
}

const asked = async (provider: Provider) => creations(await provider.state()).length;

const waitOf = (world: World) => {
  const report = stepsReport(world.store) as Extract<StepsReport, { runner: true }>;
  return report.waits.find(({ batch }) => batch === "b1");
};

const rentalEvents = (world: World) =>
  readFileSync(join(world.store, "_pipeline", "events.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => (JSON.parse(line) as { type: string }).type)
    .filter((type) => type.startsWith("thurcast.rental."));

async function waiting(t: TestContext, more: RentalSettings = {}) {
  const { world, provider } = await withoutStock(t, more);
  const run = cliStart(world, "run", "--wait-for-gpu");
  await until(async () => (await asked(provider)) >= 4, "four attempts");
  return { world, provider, run };
}

test("a run waits for a GPU type without stock, asks again, and rents one machine once there is one", async (t) => {
  const { world, provider, run } = await waiting(t);
  const wait = waitOf(world);
  assert.equal(wait?.gpu_type, RTX_4090);
  assert.equal(wait?.ended, undefined);
  assert.ok((wait?.attempts ?? 0) >= 3);
  assert.deepEqual(rentalEvents(world), [
    "thurcast.rental.requested",
    "thurcast.rental.deleted",
    "thurcast.rental.waiting",
  ]);
  assert.equal(instanceRecords(world).length, 1);

  await provider.behave({ refuse_create: null });
  assert.equal(await run.exited, 0);

  assert.equal((await provider.state()).created.length, 1);
  assert.deepEqual((await provider.state()).pods, []);
  assert.equal(instanceRecords(world).length, 1);
  assert.equal(waitOf(world), undefined);
});

test("a free machine too small for the request is waited for as well", async (t) => {
  const { world, provider } = await withoutStock(t);
  await provider.behave({
    refuse_create: {
      status: 400,
      detail: "This machine does not have the resources to deploy your pod. Please try a different machine",
    },
  });
  const run = cliStart(world, "run", "--wait-for-gpu");
  await until(async () => (await asked(provider)) >= 3, "three attempts");
  await provider.behave({ refuse_create: null });
  assert.equal(await run.exited, 0);
  assert.equal((await provider.state()).created.length, 1);
});

test("a run that is not asked to wait ends at once and says why", async (t) => {
  const { world, provider } = await withoutStock(t);
  const run = cliJson<RunReport>(world, "run");
  assert.equal(run.code, 1);
  assert.equal(await asked(provider), 1);
  assert.match(waitOf(world)?.ended ?? "", /no longer any instances available/);
});

test("any other refusal ends the wait", async (t) => {
  const { world, provider, run } = await waiting(t);
  await provider.behave({ refuse_create: { status: 402, detail: "insufficient balance" } });
  assert.equal(await run.exited, 1);
  assert.match(waitOf(world)?.ended ?? "", /402.*insufficient balance/);
});

test("each attempt reads the settings and the price again", async (t) => {
  const off = await waiting(t);
  writeSettings(off.world, { ...enabled(off.provider, SOON), enabled: false });
  assert.equal(await off.run.exited, 1);
  assert.match(waitOf(off.world)?.ended ?? "", /rentals.enabled/);

  const dearer = await waiting(t, { ceiling: 1 });
  await dearer.provider.behave({ prices: { [RTX_4090]: { secure: 500, community: 500 } }, refuse_create: null });
  assert.equal(await dearer.run.exited, 1);
  assert.match(waitOf(dearer.world)?.ended ?? "", /rentals.ceiling/);
  assert.equal((await dearer.provider.state()).created.length, 0);
});

test("the wait ends at its longest time", async (t) => {
  const { world } = await withoutStock(t, { gpuWaitSeconds: 0.3 });
  const run = cliJson<RunReport>(world, "run", "--wait-for-gpu");
  assert.equal(run.code, 1);
  assert.match(waitOf(world)?.ended ?? "", /no NVIDIA GeForce RTX 4090 was rented: none was free/);
});

test("a person stops the wait, and nothing is left", async (t) => {
  const { world, provider, run } = await waiting(t);
  const stop = cli(world, "rentals", "stop-waiting");
  assert.equal(stop.code, 0, stop.stderr);
  assert.equal(await run.exited, 1);
  assert.match(waitOf(world)?.ended ?? "", /the wait was stopped/);
  assert.equal((await provider.state()).created.length, 0);
  assert.equal(cli(world, "rentals", "stop-waiting").code, 1);

  await provider.behave({ refuse_create: null });
  assert.equal(cliJson<RunReport>(world, "run", "--wait-for-gpu").code, 0);
});

test("a runner killed while it waits is shown as ended", async (t) => {
  const { world, run } = await waiting(t);
  run.child.kill("SIGKILL");
  await run.exited;
  assert.match(waitOf(world)?.ended ?? "", /the runner ended/);
});
