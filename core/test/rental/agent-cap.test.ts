import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { giveGrant, grantState, type Starter } from "../../src/rental/allowance.ts";
import { readInstances, writeInstance } from "../../src/rental/ledger.ts";
import { silent } from "../../src/runner/events.ts";
import { type RunReport, runQueue } from "../../src/runner/runner.ts";
import { addBatch, cliJson, cliStart, idleGpu, until, type World } from "../runner/support.ts";
import {
  creations,
  enabled,
  instanceRecords,
  type Provider,
  present,
  projectedCost,
  type RentalSettings,
  rentalWorld,
  rentedBatch,
  rentedWorker,
  RTX_4090,
  startProvider,
  writeSettings,
} from "./support.ts";

const NO_STOCK = {
  status: 400,
  detail: "There are no longer any instances available with the requested specifications.",
};
const DEAR = "NVIDIA Dear 80";
const both = (price: number) => ({ secure: price, community: price });
const ONE_JOB = projectedCost(1);
const HOUR = 3_600_000;
const agent: Starter = { kind: "agent", name: "session lantern" };
const person: Starter = { kind: "person", who: "robin" };

type Setup = { agentCap?: number | undefined; settings?: RentalSettings; behaviour?: object; rental?: object };

async function queued(t: TestContext, { agentCap, settings = {}, behaviour = {}, rental = {} }: Setup = {}) {
  const world = rentalWorld();
  const provider = await startProvider(t, behaviour);
  const { agentCap: _, ...uncapped } = enabled(provider, { gpuRetrySeconds: 0.05, ...settings });
  writeSettings(world, agentCap === undefined ? uncapped : { ...uncapped, agentCap });
  const added = addBatch(world, rentedBatch("b1", ["crate"], {}, { workers: { gpu: rentedWorker(rental) } }));
  assert.equal(added.code, 0, added.stderr);
  return { world, provider };
}

const runAs = (world: World, startedBy?: Starter, waitForGpu = false) =>
  runQueue({
    store: world.store,
    env: world.env,
    publish: silent,
    gpu: idleGpu,
    gpuLock: present(world.env.THURCAST_GPU_LOCK),
    commit: "testcommit",
    waitForGpu,
    ...(startedBy ? { startedBy } : {}),
  });

function startRun(t: TestContext, world: World, ...more: string[]) {
  const run = cliStart(world, "run", ...more);
  t.after(() => run.child.kill("SIGKILL"));
  return run;
}

const reasonOf = (report: RunReport) => report.rentals[0]?.reason ?? "";

async function assertNothingWasAsked(provider: Provider, world: World) {
  assert.equal(creations(await provider.state()).length, 0, "the provider got no create request");
  assert.deepEqual(instanceRecords(world), [], "no instance is on record");
}

const grant = (world: World, amount: number, now = Date.now()) =>
  giveGrant(world.store, { amount, hours: 1, by: "robin", ceilingLeft: 100 }, now);

test("an agent with no cap set and no cost history rents nothing", async (t) => {
  const { world, provider } = await queued(t);
  const run = cliJson<RunReport>(world, "run");
  assert.equal(run.code, 1);
  assert.match(
    reasonOf(run.report),
    /no instance was created: an agent on the command line may not rent this: its projected cost of \$0\.0890 is over the agent cap of \$0\.0000 per machine, and no budget is granted; a person can start the run on the page/,
  );
  await assertNothingWasAsked(provider, world);
});

test("a run under a Fleet Task is refused under the Task's name", async (t) => {
  const { world, provider } = await queued(t);
  world.env.FLEET_TASK = "crate-builder";
  assert.match(reasonOf(cliJson<RunReport>(world, "run").report), /Fleet Task crate-builder may not rent this/);
  await assertNothingWasAsked(provider, world);
});

test("an agent over the cap rents nothing, and under it rents", async (t) => {
  const over = await queued(t, { agentCap: ONE_JOB - 0.001 });
  assert.match(reasonOf(await runAs(over.world, agent)), /session lantern may not rent this/);
  await assertNothingWasAsked(over.provider, over.world);

  const under = await queued(t, { agentCap: ONE_JOB + 0.001 });
  const report = await runAs(under.world, agent);
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal((await under.provider.state()).created.length, 1);
});

test("a batch that declares no time at all still rents nothing for an agent with the cap at 0", async (t) => {
  const { world, provider } = await queued(t, { agentCap: 0, rental: { startup_seconds: 0, seconds_per_job: 0 } });
  assert.match(reasonOf(await runAs(world, agent)), /session lantern may not rent this/);
  await assertNothingWasAsked(provider, world);
});

test("a person rents with the cap at 0, and the record says who started the run", async (t) => {
  const { world, provider } = await queued(t, { agentCap: 0 });
  assert.equal((await runAs(world, person)).ok, true);
  assert.equal((await provider.state()).created.length, 1);
  assert.deepEqual(instanceRecords(world)[0]?.started_by, person);
});

test("a run that does not say who started it is an agent's", async (t) => {
  const refused = await queued(t, { agentCap: 0 });
  assert.match(reasonOf(await runAs(refused.world)), /an unknown starter may not rent this/);
  await assertNothingWasAsked(refused.provider, refused.world);

  const allowed = await queued(t, { agentCap: 1 });
  assert.equal((await runAs(allowed.world)).ok, true);
  assert.deepEqual(instanceRecords(allowed.world)[0]?.started_by, { kind: "agent", name: "an unknown starter" });
});

test("a wait ends without another request when the price rises over the cap between attempts", async (t) => {
  const { world, provider } = await queued(t, {
    agentCap: 1,
    behaviour: {
      refuse_create: NO_STOCK,
      changes: [
        {
          request: `GET /catalog/gpus/${RTX_4090}`,
          nth: 3,
          behaviour: { prices: { [RTX_4090]: both(50) }, refuse_create: null },
        },
      ],
    },
  });
  assert.equal(await startRun(t, world, "--wait-for-gpu").exited, 1);
  assert.equal(creations(await provider.state()).length, 2, "the attempt that read the new price asked for nothing");
  assert.equal((await provider.state()).created.length, 0);
  const wait = JSON.parse(readFileSync(join(world.store, "_pipeline", "rentals", "waits", "b1--gpu.json"), "utf8"));
  assert.match(wait.ended, /over the agent cap of \$1\.0000 per machine/);
});

test("a fallback type over the cap is not asked for when the first, under it, has no stock", async (t) => {
  const { world, provider } = await queued(t, {
    agentCap: 1,
    behaviour: { sold_out: [RTX_4090], prices: { [RTX_4090]: both(0.89), [DEAR]: both(50) } },
    rental: { fallback_gpus: [{ gpu_type: DEAR, price_per_hour: 50 }] },
  });
  const report = await runAs(world, agent);
  assert.match(reasonOf(report), new RegExp(`${DEAR}: session lantern may not rent this`));
  assert.equal(creations(await provider.state()).length, 1, "only the first type was asked for");
  assert.deepEqual((await provider.state()).created, []);
});

test("a cheaper fallback type under the cap is rented when the first is over it", async (t) => {
  const { world, provider } = await queued(t, {
    agentCap: 1,
    behaviour: { prices: { [DEAR]: both(50), [RTX_4090]: both(0.89) } },
    rental: { gpu_type: DEAR, fallback_gpus: [{ gpu_type: RTX_4090, price_per_hour: 0.89 }] },
  });
  assert.equal((await runAs(world, agent)).ok, true);
  assert.equal(creations(await provider.state()).length, 1);
  assert.equal(instanceRecords(world)[0]?.gpu_type, RTX_4090);
});

test("a record reused for another GPU type replaces its reservation, and no stock gives it back", async (t) => {
  const { world, provider } = await queued(t, {
    behaviour: { sold_out: [RTX_4090], never_start: true, prices: { [RTX_4090]: both(20), [DEAR]: both(30) } },
    rental: { fallback_gpus: [{ gpu_type: DEAR, price_per_hour: 30 }] },
  });
  grant(world, 4);
  const run = startRun(t, world);
  await until(async () => (await provider.state()).created.length === 1, "the second type to be created");
  const state = grantState(world.store);
  assert.equal(state?.uses.length, 1);
  assert.equal(state?.reserved, projectedCost(1, 30), "20 and 30 USD per hour together would pass the 4 USD granted");
  run.child.kill("SIGTERM");
  await run.exited;

  const without = await queued(t, {
    behaviour: { sold_out: [RTX_4090, DEAR], prices: { [RTX_4090]: both(20), [DEAR]: both(30) } },
    rental: { fallback_gpus: [{ gpu_type: DEAR, price_per_hour: 30 }] },
  });
  grant(without.world, 4);
  assert.equal((await runAs(without.world, agent)).ok, false);
  assert.equal(grantState(without.world.store)?.left, 4);
});

test("an expired grant rents nothing", async (t) => {
  const { world, provider } = await queued(t);
  grant(world, 5, Date.now() - 2 * HOUR);
  assert.match(reasonOf(await runAs(world, agent)), /the budget expired at/);
  await assertNothingWasAsked(provider, world);
});

test("a use settles at the real cost once the machine is deleted", async (t) => {
  const { world } = await queued(t);
  grant(world, 5);
  const report = await runAs(world, agent);
  assert.equal(report.ok, true, JSON.stringify(report));
  const state = present(grantState(world.store));
  assert.equal(state.reserved, 0);
  assert.equal(state.uses.length, 1);
  assert.equal(state.uses[0]?.started_by, "session lantern");
  assert.ok(Math.abs(state.spent - present(report.rentals[0]?.cost)) < 1e-6);
  assert.ok(state.spent > 0 && state.spent < ONE_JOB);
});

test("a machine the watchdog deletes settles its use too", async (t) => {
  const { world, provider } = await queued(t, { behaviour: { start_delay_ms: 60_000 } });
  grant(world, 5);
  const run = startRun(t, world);
  await until(() => instanceRecords(world)[0]?.id != null, "the machine to be on record");
  run.child.kill("SIGKILL");
  await run.exited;
  assert.equal(grantState(world.store)?.reserved, ONE_JOB);
  assert.equal(cliJson(world, "rentals", "watchdog").code, 0);
  assert.deepEqual((await provider.state()).pods, []);
  assert.equal(grantState(world.store)?.reserved, 0);
});

const BAD_GRANT = "g-20261224T000000Z.json";

function writeBadGrant(world: World) {
  const folder = join(world.store, "_pipeline", "rentals", "grants");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, BAD_GRANT), "{");
}

test("two rented batches of a person both end beside a grant file that cannot be read", async (t) => {
  const { world, provider } = await queued(t, { agentCap: 0 });
  assert.equal(addBatch(world, rentedBatch("b2", ["barrel"])).code, 0);
  writeBadGrant(world);
  const report = await runAs(world, person);
  assert.equal(report.ran, 2);
  assert.equal(creations(await provider.state()).length, 2);
  assert.deepEqual((await provider.state()).pods, []);
  assert.ok(instanceRecords(world).every(({ deleted_at }) => deleted_at));
});

test("an agent beside a grant file that cannot be read rents nothing, even under the cap, and the reason names the file", async (t) => {
  const { world, provider } = await queued(t, { agentCap: 100 });
  writeBadGrant(world);
  assert.match(reasonOf(await runAs(world, agent)), new RegExp(`session lantern may not rent this.*${BAD_GRANT}`));
  await assertNothingWasAsked(provider, world);
});

test("the watchdog deletes every leftover machine beside a grant file that cannot be read", async (t) => {
  const { world, provider } = await queued(t, { agentCap: 100, behaviour: { start_delay_ms: 60_000 } });
  const run = startRun(t, world);
  await until(() => instanceRecords(world)[0]?.id != null, "a machine on record");
  run.child.kill("SIGKILL");
  await run.exited;
  const first = present(readInstances(world.store)[0]);
  const second = `${first.name}-left`;
  await provider.seedPod(second);
  const { id } = present((await provider.state()).pods.find(({ name }) => name === second));
  writeInstance(world.store, { ...first, name: second, id });
  assert.equal((await provider.state()).pods.length, 2);
  writeBadGrant(world);
  assert.equal(cliJson(world, "rentals", "watchdog").code, 0);
  assert.deepEqual((await provider.state()).pods, []);
  assert.ok(instanceRecords(world).every(({ deleted_at }) => deleted_at));
});

test("a batch that states 1 second per job is held to what the store's machines cost before", async (t) => {
  const { world, provider } = await queued(t, { agentCap: 0.5, rental: { startup_seconds: 0, seconds_per_job: 1 } });
  const past = Date.now() - 24 * HOUR;
  const at = (seconds: number) => new Date(past + seconds * 1000).toISOString();
  writeInstance(world.store, {
    version: 2,
    name: "earlier-machine",
    provider: "runpod",
    id: "earlier",
    batch: "b0",
    round: "r1",
    worker: "gpu",
    stages: rentedBatch("b0", ["crate"]).stages.map(({ stage }: { stage: string }) => stage),
    gpu_type: RTX_4090,
    gpu_count: 1,
    price_per_hour: 1,
    projected_seconds: 3600,
    created_at: at(0),
    running_at: at(60),
    deleted_at: at(3600),
    jobs: 1,
    sampled: { model_load: 0, compute: 0, waiting: 0 },
    transfers: { files: 0, bytes: 0, retries: 0 },
  });
  const reason = reasonOf(await runAs(world, agent));
  assert.match(reason, /its projected cost of \$1\.0000 is over the agent cap of \$0\.5000 per machine/);
  assert.equal(creations(await provider.state()).length, 0);
});
