import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { StepsReport } from "../../src/steps.ts";
import { stepsReport } from "../../src/steps.ts";
import { readWaits } from "../../src/rental/waiting.ts";
import { addBatch, cli, cliJson, cliStart, stage, until, type World } from "../runner/support.ts";
import type { DryRun } from "../../src/rental/dry-run.ts";
import type { RunReport } from "../../src/runner/runner.ts";
import {
  creations,
  enabled,
  fakeKeychain,
  instanceRecords,
  PRICE_PER_HOUR,
  type Provider,
  RTX_4090,
  rentalWorld,
  rentedBatch,
  rentedWorker,
  type RentalSettings,
  startProvider,
  writeAccountSettings,
  writeSettings,
} from "./support.ts";

const NO_STOCK = {
  status: 400,
  detail:
    "There are no longer any instances available with the requested specifications. Please refresh and try again.",
};
const UNANSWERED = 0;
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
  await dearer.provider.behave({ prices: { [RTX_4090]: { secure: 500, community: 500 } } });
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

const FIRST = "first-gpu";
const SECOND = "second-gpu";

async function twoMachines(t: TestContext, more: RentalSettings = {}) {
  const world = rentalWorld();
  const provider = await startProvider(t);
  const settings = enabled(provider, { ...SOON, ...more });
  writeSettings(world, settings);
  const added = addBatch(
    world,
    rentedBatch(
      "b1",
      ["anvil"],
      {},
      {
        workers: { [FIRST]: rentedWorker(), [SECOND]: rentedWorker() },
        stages: [
          stage("shape", { worker: FIRST, placement: "rented", params: { sleep_ms: 1000 } }),
          stage("texture", { worker: SECOND, placement: "rented", needs: ["shape"], params: { sleep_ms: 10 } }),
        ],
      },
    ),
  );
  assert.equal(added.code, 0, added.stderr);
  const run = cliStart(world, "run", "--wait-for-gpu");
  await until(async () => (await provider.state()).posts.length >= 1, "the first machine's job");
  return { world, provider, settings, run };
}

const waitsFor = (world: World, name: string) => {
  const report = stepsReport(world.store) as Extract<StepsReport, { runner: true }>;
  return report.waits.some(({ worker, ended }) => worker === name && ended === undefined);
};

test("no other machine is kept while a batch waits for its next one", async (t) => {
  const { world, provider, run } = await twoMachines(t, { idleWindowSeconds: 600 });
  await provider.behave({ refuse_create: NO_STOCK });
  await until(() => waitsFor(world, SECOND), "the second machine's wait");
  await until(async () => (await provider.state()).pods.length === 0, "the idle machine to be deleted");
  assert.equal(cli(world, "rentals", "stop-waiting").code, 0);
  assert.equal(await run.exited, 1);
});

test("rentals turned off while a batch runs keep its next machine from being rented, and the machine is still deleted", async (t) => {
  const { world, provider, settings, run } = await twoMachines(t, { idleWindowSeconds: 1 });
  writeSettings(world, { ...settings, enabled: false });
  assert.equal(await run.exited, 1);
  assert.equal((await provider.state()).created.length, 1);
  assert.deepEqual((await provider.state()).pods, []);
  assert.equal(instanceRecords(world)[0]?.deleted_at === null, false);
});

test("settings that cannot be read end the wait, and nothing is rented for any job", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t, { refuse_create: NO_STOCK });
  const settings = enabled(provider, { gpuRetrySeconds: 0.3 });
  writeSettings(world, settings);
  addBatch(world, rentedBatch("b1", ["anvil", "barrel"]));
  const run = cliStart(world, "run", "--wait-for-gpu");
  await until(() => waitOf(world) !== undefined, "the wait");
  writeFileSync(join(world.store, "_pipeline", "settings.json"), "{ broken");
  await provider.behave({ refuse_create: null });
  assert.equal(await run.exited, 1);
  assert.equal((await provider.state()).created.length, 0);
  writeSettings(world, settings);
  assert.match(waitOf(world)?.ended ?? "", /settings.json/);
});

test("once a machine is found the page no longer says it waits, and a stop is refused", async (t) => {
  const { world, provider, run } = await waiting(t);
  await provider.behave({ refuse_create: null, start_delay_ms: 2000 });
  await until(async () => (await provider.state()).pods.length === 1, "a machine");
  await until(() => waitOf(world) === undefined, "the wait to leave the report");
  assert.equal(cli(world, "rentals", "stop-waiting").code, 1);
  assert.equal(await run.exited, 0);
});

test("an account that refuses for another reason is not asked again while another one has no stock", async (t) => {
  const world = rentalWorld();
  const soldOut = await startProvider(t, { refuse_create: NO_STOCK });
  const broke = await startProvider(t, { refuse_create: { status: 402, detail: "insufficient balance" } });
  const keychain = fakeKeychain(t, world.env);
  const account = (id: string, provider: Provider) => {
    keychain.seed(
      ["service", "thurcast-test", "kind", "rental-account", "provider", "runpod", "account", id],
      "test-key",
    );
    return { id, provider: "runpod", label: id, baseUrl: provider.url, enabled: true };
  };
  const accounts = [account("one", soldOut), account("two", broke)];
  writeAccountSettings(world, { ...enabled(soldOut, SOON), accounts, order: ["one", "two"] });
  addBatch(world, rentedBatch("b1", ["anvil"]));
  const run = cliStart(world, "run", "--wait-for-gpu");
  await until(async () => (await asked(soldOut)) >= 6, "six attempts");
  assert.equal(await asked(broke), 1);
  assert.equal(instanceRecords(world).length, 2);
  assert.equal(cli(world, "rentals", "stop-waiting").code, 0);
  assert.equal(await run.exited, 1);
});

test("a provider that does not answer for a moment does not end the wait", async (t) => {
  const { provider, run } = await waiting(t);
  await provider.behave({ prices_down: true });
  await new Promise((resolve) => setTimeout(resolve, 500));
  await provider.behave({ prices_down: false, refuse_create: null });
  assert.equal(await run.exited, 0);
});

test("a dry run leaves a stopped batch out unless it is asked for by name", async (t) => {
  const { world } = await withoutStock(t, { prices: { [RTX_4090]: 0.89 } });
  addBatch(world, rentedBatch("b2", ["barrel"]));
  assert.equal(cli(world, "stop", "--batch", "b1", "--reason", "another one takes its place").code, 0);
  const planned = (...only: string[]) =>
    cliJson<DryRun>(world, "run", "--dry-run", ...only).report.rentals.map(({ batch }) => batch);
  assert.deepEqual(planned(), ["b2"]);
  assert.deepEqual(planned("--batch", "b1"), ["b1"]);
});

test("no run waits while an idle machine cannot be deleted, and one refusal to delete it is tried again", async (t) => {
  const stuck = await twoMachines(t, { idleWindowSeconds: 600 });
  await stuck.provider.behave({ refuse_create: NO_STOCK, refuse_delete: true });
  assert.equal(await stuck.run.exited, 1);
  assert.equal(waitsFor(stuck.world, SECOND), false);

  const once = await twoMachines(t, { idleWindowSeconds: 600 });
  await once.provider.behave({ refuse_create: NO_STOCK, refuse_deletes: 1 });
  await until(() => waitsFor(once.world, SECOND), "the second machine's wait");
  assert.deepEqual((await once.provider.state()).pods, []);
  assert.equal(cli(once.world, "rentals", "stop-waiting").code, 0);
  await once.run.exited;
});

test("a stop asked for during an attempt that fails for another reason does not reach the next batch", async (t) => {
  const { world, provider, run } = await waiting(t, { gpuRetrySeconds: 1 });
  addBatch(world, rentedBatch("b2", ["barrel"]));
  const attempts = async () => creations(await provider.state()).map(({ status }) => status);
  await provider.behave({ refuse_create: { status: 402, detail: "insufficient balance" }, hold_creates: true });
  await until(async () => (await attempts()).includes(UNANSWERED), "the attempt that will fail");
  assert.equal(cli(world, "rentals", "stop-waiting").code, 0);
  await provider.behave({ hold_creates: false });
  await run.exited;
  assert.ok((await attempts()).includes(402));
  assert.equal(existsSync(join(world.store, "_pipeline", "rentals", "stop-waiting")), false);
});

test("a stop that arrives after the wait it was meant for is over leaves the next wait alone", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t, { refuse_create: NO_STOCK });
  writeSettings(world, enabled(provider, SOON));
  const cheap = rentedWorker({ max_price_per_hour: PRICE_PER_HOUR });
  const stages = [
    stage("shape", { worker: FIRST, placement: "rented" }),
    stage("texture", { worker: SECOND, placement: "rented" }),
  ];
  addBatch(world, rentedBatch("b1", ["anvil"], {}, { workers: { [FIRST]: cheap, [SECOND]: rentedWorker() }, stages }));
  const run = cliStart(world, "run", "--wait-for-gpu");
  await until(() => waitsFor(world, FIRST), "the first wait");

  const meantFor = readWaits(world.store);
  const dearer = PRICE_PER_HOUR + 1;
  await provider.behave({ prices: { [RTX_4090]: { secure: dearer, community: dearer } } });
  await until(() => waitsFor(world, SECOND), "the second wait");
  for (const stop of [JSON.stringify(meantFor), "", "[null]"]) {
    writeFileSync(join(world.store, "_pipeline", "rentals", "stop-waiting"), stop);
    const before = await asked(provider);
    await until(async () => run.child.exitCode !== null || (await asked(provider)) >= before + 4, "more attempts");
    assert.equal(waitsFor(world, SECOND), true, stop);
  }
  assert.equal(cli(world, "rentals", "stop-waiting").code, 0);
  assert.equal(await run.exited, 1);
});

test("a machine a killed runner left is deleted before a run waits, even when the first deletion fails", async (t) => {
  const { world, provider, run } = await twoMachines(t);
  run.child.kill("SIGKILL");
  await run.exited;
  await provider.behave({ refuse_create: NO_STOCK, refuse_deletes: 1 });
  const next = cliStart(world, "run", "--wait-for-gpu");
  await until(() => waitsFor(world, FIRST), "the wait");
  assert.deepEqual((await provider.state()).pods, []);
  assert.equal(cli(world, "rentals", "stop-waiting").code, 0);
  await next.exited;
});

test("a stop pressed while the provider is being asked says that the wait was stopped", async (t) => {
  const { world, provider, run } = await waiting(t);
  await provider.behave({ create_delay_ms: 1000 });
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(cli(world, "rentals", "stop-waiting").code, 0);
  assert.equal(await run.exited, 1);
  assert.match(waitOf(world)?.ended ?? "", /the wait was stopped/);
});
