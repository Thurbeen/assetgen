import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { storeSecret } from "../../src/rental/keychain.ts";
import type { DryRun } from "../../src/rental/dry-run.ts";
import type { RunReport } from "../../src/runner/runner.ts";
import { type StepsReport, stepsReport } from "../../src/steps.ts";
import { addBatch, cli, cliJson, cliStart, until } from "../runner/support.ts";
import {
  enabled,
  fakeKeychain,
  instanceRecords,
  type RentalSettings,
  rentalWorld,
  rentedBatch,
  rentedWorker,
  startProvider,
  writeAccountSettings,
  writeSettings,
} from "./support.ts";

const CHEAP = "NVIDIA Cheap 48";
const MIDDLE = "NVIDIA Middle 48";
const DEAR = "NVIDIA Dear 80";
const both = (price: number) => ({ secure: price, community: price });
const PRICES = { [CHEAP]: both(0.5), [MIDDLE]: both(1), [DEAR]: both(2) };
const FALLBACKS = [
  { gpu_type: MIDDLE, price_per_hour: 1 },
  { gpu_type: DEAR, price_per_hour: 2 },
];

async function choosing(t: TestContext, soldOut: string[], rental = {}, settings: RentalSettings = {}) {
  const world = rentalWorld();
  const provider = await startProvider(t, { sold_out: soldOut, prices: PRICES });
  writeSettings(world, enabled(provider, { gpuRetrySeconds: 0.05, ...settings }));
  const gpu = rentedWorker({
    gpu_type: CHEAP,
    price_per_hour: 0.5,
    fallback_gpus: FALLBACKS,
    startup_seconds: 3300,
    seconds_per_job: 300,
    ...rental,
  });
  addBatch(world, rentedBatch("b1", ["anvil"], {}, { workers: { gpu } }));
  return { world, provider };
}

const typeOf = (world: Awaited<ReturnType<typeof choosing>>["world"]) => instanceRecords(world)[0]?.gpu_type;

test("the next GPU type is asked for when the first has no stock, and one machine is rented", async (t) => {
  const { world, provider } = await choosing(t, [CHEAP]);
  const run = cliJson<RunReport>(world, "run");
  assert.equal(run.code, 0, run.stderr);
  assert.equal(typeOf(world), MIDDLE);
  assert.equal((await provider.state()).created.length, 1);
  assert.equal(instanceRecords(world).length, 1);
});

test("a type over the highest price, or over what is left of the batch limit, is passed over", async (t) => {
  for (const limit of [{ max_price_per_hour: 1.5 }, { max_cost: 1.5 }]) {
    const { world, provider } = await choosing(t, [CHEAP, MIDDLE], limit);
    assert.equal(cliJson<RunReport>(world, "run").code, 1);
    assert.equal((await provider.state()).created.length, 0);
  }
});

test("a run waits for whichever type is free first, and the page names how many it asks for", async (t) => {
  const { world, provider } = await choosing(t, [CHEAP, MIDDLE, DEAR]);
  const run = cliStart(world, "run", "--wait-for-gpu");
  const wait = () => (stepsReport(world.store) as Extract<StepsReport, { runner: true }>).waits[0];
  await until(() => (wait()?.attempts ?? 0) >= 2, "two rounds of attempts");
  assert.equal(wait()?.gpu_type, CHEAP);
  assert.deepEqual(wait()?.fallback_gpus, [MIDDLE, DEAR]);
  await provider.behave({ sold_out: [CHEAP, MIDDLE] });
  assert.equal(await run.exited, 0);
  assert.equal(typeOf(world), DEAR);
  assert.equal(instanceRecords(world).length, 1);
});

test("an account that refuses for another reason ends the wait, whatever the first type said", async (t) => {
  const { world, provider } = await choosing(t, [CHEAP]);
  await provider.behave({ refuse_create: { status: 402, detail: "insufficient balance" } });
  const run = cliStart(world, "run", "--wait-for-gpu");
  assert.equal(await run.exited, 1);
});

test("a provider that is asked too often does not end the wait", async (t) => {
  const { world, provider } = await choosing(t, [CHEAP, MIDDLE, DEAR]);
  const run = cliStart(world, "run", "--wait-for-gpu");
  await until(
    () => (stepsReport(world.store) as Extract<StepsReport, { runner: true }>).waits.length === 1,
    "the first attempt",
  );
  await provider.behave({ sold_out: [], refuse_create: { status: 429, detail: "slow down" } });
  await new Promise((resolve) => setTimeout(resolve, 500));
  await provider.behave({ refuse_create: null });
  assert.equal(await run.exited, 0);
});

test("a dry run projects the dearest type that fits the batch limit", async (t) => {
  const all = await choosing(t, []);
  const dry = cliJson<DryRun>(all.world, "run", "--dry-run").report.rentals[0];
  assert.equal(dry?.projected_cost, 2);
  assert.equal(dry?.price_per_hour, 2);
  assert.deepEqual(dry?.fallback_gpus, [MIDDLE, DEAR]);
  const limited = await choosing(t, [], { max_cost: 1.5 });
  assert.equal(cliJson<DryRun>(limited.world, "run", "--dry-run").report.rentals[0]?.projected_cost, 1);
  assert.match(cli(limited.world, "run", "--dry-run", "--batch", "b1").stdout, /2 other types/);
});

const waitOf = (world: Awaited<ReturnType<typeof choosing>>["world"]) =>
  (stepsReport(world.store) as Extract<StepsReport, { runner: true }>).waits[0];

test("a provider that is asked too often from the first attempt on does not end the wait", async (t) => {
  const { world, provider } = await choosing(t, []);
  await provider.behave({ refuse_create: { status: 429, detail: "slow down" } });
  const run = cliStart(world, "run", "--wait-for-gpu");
  await until(() => (waitOf(world)?.attempts ?? 0) >= 2, "two rounds of attempts");
  await provider.behave({ refuse_create: null });
  assert.equal(await run.exited, 0);
  assert.equal(instanceRecords(world).length, 1);
});

test("a type the provider refuses for itself leaves the other types to ask", async (t) => {
  const { world, provider } = await choosing(t, [CHEAP]);
  await provider.behave({ refuse_types: [MIDDLE] });
  assert.equal(cliJson<RunReport>(world, "run").code, 0);
  assert.equal(typeOf(world), DEAR);
});

test("secrets the provider would not delete while it was asked too often stay on record", async (t) => {
  const { world, provider } = await choosing(t, [CHEAP, MIDDLE, DEAR], { secrets: { HF_TOKEN: "huggingface" } });
  fakeKeychain(t, world.env);
  storeSecret(world.env, "huggingface", "Hugging Face token", "fake-token");
  const run = cliStart(world, "run", "--wait-for-gpu");
  await until(() => waitOf(world) !== undefined, "the wait");
  await provider.behave({
    sold_out: [],
    refuse_create: { status: 429, detail: "slow down" },
    refuse_secret_delete: true,
  });
  const before = waitOf(world)?.attempts ?? 0;
  await until(() => (waitOf(world)?.attempts ?? 0) >= before + 3, "three more attempts");
  await provider.behave({ refuse_create: null, refuse_secret_delete: false });
  await run.exited;
  assert.equal(instanceRecords(world)[0]?.ended, "drained");
  assert.deepEqual((await provider.state()).secrets, []);
});

test("a dry run picks a type that fits the ceiling, as the run does", async (t) => {
  const { world } = await choosing(t, [], {}, { ceiling: 1.2 });
  const { report } = cliJson<DryRun>(world, "run", "--dry-run");
  assert.equal(report.would_refuse, null);
  assert.equal(report.projected_cost, 1);
  assert.equal(cliJson<RunReport>(world, "run").code, 0);
});

test("a dry run refuses when every type is over the highest price", async (t) => {
  const { world } = await choosing(t, [], { max_price_per_hour: 0.4 });
  assert.match(cliJson<DryRun>(world, "run", "--dry-run").report.would_refuse ?? "", /over the \$0\.4000 per hour/);
  assert.equal(cliJson<RunReport>(world, "run").code, 1);
});

test("a stop pressed while one type is asked for keeps the next from being rented", async (t) => {
  const { world, provider } = await choosing(t, [CHEAP, MIDDLE, DEAR]);
  const run = cliStart(world, "run", "--wait-for-gpu");
  await until(() => waitOf(world) !== undefined, "the wait");
  await provider.behave({ create_delay_ms: 8000, sold_out: [CHEAP] });
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(cli(world, "rentals", "stop-waiting").code, 0);
  assert.equal(await run.exited, 1);
  assert.equal((await provider.state()).created.length, 0);
});

test("no other type is asked for after a creation without an answer, and the machine is found later", async (t) => {
  const { world, provider } = await choosing(t, []);
  await provider.behave({ lost_creates: 1, lists_nothing: true });
  assert.equal(cliJson<RunReport>(world, "run").code, 1);
  assert.equal((await provider.state()).created.length, 1);
  assert.equal(instanceRecords(world)[0]?.deleted_at, null);
  assert.ok(instanceRecords(world)[0]?.stop_at);
  const day = 86_400_000;
  const path = join(world.store, "_pipeline", "rentals", "instances", `${instanceRecords(world)[0]?.name}.json`);
  const kept = JSON.parse(readFileSync(path, "utf8"));
  const earlier = (at: string) => new Date(Date.parse(at) - day).toISOString();
  writeFileSync(path, JSON.stringify({ ...kept, created_at: earlier(kept.created_at), stop_at: undefined }));
  assert.equal(cliJson<DryRun>(world, "run", "--dry-run").report.spent, 0);
  await provider.behave({ lists_nothing: false });
  cli(world, "rentals", "watchdog");
  assert.deepEqual((await provider.state()).pods, []);
});

test("a machine that was created without an answer and deleted stays in the cost", async (t) => {
  const { world, provider } = await choosing(t, []);
  await provider.behave({ lost_creates: 1 });
  cliJson<RunReport>(world, "run");
  assert.deepEqual((await provider.state()).pods, []);
  const [first] = instanceRecords(world);
  assert.notEqual(first?.deleted_at, first?.created_at);
  assert.equal((await provider.state()).created.length, 1);
});

test("a price the provider will not tell yet does not end the wait", async (t) => {
  const { world, provider } = await choosing(t, []);
  await provider.behave({ refuse_catalog: 429 });
  const run = cliStart(world, "run", "--wait-for-gpu");
  await until(() => (waitOf(world)?.attempts ?? 0) >= 2, "two rounds of attempts");
  await provider.behave({ refuse_catalog: null });
  assert.equal(await run.exited, 0);
});

test("a dry run refuses when no account has enough left", async (t) => {
  const { world, provider } = await choosing(t, []);
  writeAccountSettings(world, {
    ...enabled(provider),
    accounts: [{ id: "main", provider: "runpod", label: "Main", enabled: true, ceiling: 0.1 }],
  });
  assert.match(cliJson<DryRun>(world, "run", "--dry-run").report.would_refuse ?? "", /account/);
  assert.equal(cliJson<RunReport>(world, "run").code, 1);
});

test("no stock is waited for whatever the status of the answer", async (t) => {
  const { world, provider } = await choosing(t, []);
  await provider.behave({ refuse_create: { status: 500, detail: "There are no longer any instances available" } });
  const run = cliStart(world, "run", "--wait-for-gpu");
  await until(() => (waitOf(world)?.attempts ?? 0) >= 2, "two rounds of attempts");
  await provider.behave({ refuse_create: null });
  assert.equal(await run.exited, 0);
});
