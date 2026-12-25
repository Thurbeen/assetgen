import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { giveGrant, grantState, type Starter } from "../../src/rental/allowance.ts";
import { storeSecret } from "../../src/rental/keychain.ts";
import { silent } from "../../src/runner/events.ts";
import { type RunReport, runQueue } from "../../src/runner/runner.ts";
import { addBatch, idleGpu, until, type World } from "../runner/support.ts";
import type { FakeBehaviour } from "./fake-provider.ts";
import {
  creations,
  enabled,
  fakeKeychain,
  instanceRecords,
  present,
  projectedCost,
  type RentalSettings,
  rentalWorld,
  rentedBatch,
  rentedWorker,
  RTX_4090,
  startProvider,
  writeAccountSettings,
  writeSettings,
} from "./support.ts";

const CREATE = "POST /pods";
const SECRET = "POST /account/secrets";
const RISEN = 50;
const BETWEEN_THE_PRICES = 1;
const agent: Starter = { kind: "agent", name: "session lantern" };
const person: Starter = { kind: "person", who: "robin" };
const NO_STOCK = {
  status: 400,
  detail: "There are no longer any instances available with the requested specifications.",
};

const risesAt = (request: string, price = RISEN, nth = 1, more: Partial<FakeBehaviour> = {}) => ({
  changes: [{ request, nth, behaviour: { prices: { [RTX_4090]: { secure: price, community: price } }, ...more } }],
});

type Setup = { behaviour?: Partial<FakeBehaviour>; settings?: RentalSettings; rental?: object };

async function queued(t: TestContext, { behaviour = risesAt(CREATE), settings = {}, rental = {} }: Setup = {}) {
  const world = rentalWorld();
  const provider = await startProvider(t, behaviour);
  writeSettings(world, enabled(provider, { gpuRetrySeconds: 0.05, ...settings }));
  const added = addBatch(world, rentedBatch("b1", ["crate"], {}, { workers: { gpu: rentedWorker(rental) } }));
  assert.equal(added.code, 0, added.stderr);
  return { world, provider };
}

const runAs = (world: World, startedBy: Starter, waitForGpu = false) =>
  runQueue({
    store: world.store,
    env: world.env,
    publish: silent,
    gpu: idleGpu,
    gpuLock: present(world.env.THURCAST_GPU_LOCK),
    commit: "testcommit",
    waitForGpu,
    startedBy,
  });

type Provider = Awaited<ReturnType<typeof startProvider>>;

async function assertDeletedUnused(report: RunReport, world: World, provider: Provider, limit: RegExp) {
  const state = await provider.state();
  const reason = report.rentals[0]?.reason ?? "";
  assert.equal(report.ok, false, "the run ends without the machine");
  assert.equal(state.created.length, 1, "one machine was created");
  assert.deepEqual(state.pods, [], "and it is gone");
  assert.deepEqual(state.posts, [], "it was given no job");
  assert.match(reason, /was deleted: it costs \$50\.0000 per hour, not the \$0\.8900 read before it was asked for/);
  assert.match(reason, limit);
  const record = present(instanceRecords(world)[0]);
  assert.equal(record.ended, "refused");
  assert.equal(record.price_per_hour, RISEN);
  assert.ok(record.deleted_at);
  const deletedAt = state.requests.findIndex(({ method }) => method === "DELETE");
  assert.ok(
    state.requests
      .slice(deletedAt)
      .some(({ method, path, status }) => method === "GET" && /\/pods\//.test(path) && status === 404),
    "the provider was asked whether it is gone",
  );
}

const LIMITS: { name: string; setup: Setup; startedBy: Starter; says: RegExp }[] = [
  {
    name: "the agent cap",
    setup: { settings: { agentCap: BETWEEN_THE_PRICES } },
    startedBy: agent,
    says: /over the agent cap of \$1\.0000 per machine/,
  },
  {
    name: "the store ceiling",
    setup: { settings: { ceiling: BETWEEN_THE_PRICES } },
    startedBy: person,
    says: /rentals\.ceiling is \$1\.0000/,
  },
  {
    name: "the batch limit",
    setup: { rental: { max_cost: BETWEEN_THE_PRICES } },
    startedBy: person,
    says: /the limit of batch b1 is \$1\.0000/,
  },
  {
    name: "the highest price the batch allows",
    setup: { rental: { max_price_per_hour: BETWEEN_THE_PRICES } },
    startedBy: person,
    says: /over the \$1\.0000 the batch allows/,
  },
];

for (const { name, setup, startedBy, says } of LIMITS)
  test(`a machine whose price rose over ${name} while it was asked for is deleted unused`, async (t) => {
    const { world, provider } = await queued(t, setup);
    await assertDeletedUnused(await runAs(world, startedBy), world, provider, says);
  });

test("a machine whose price rose over the ceiling of its account while it was asked for is deleted unused", async (t) => {
  const { world, provider } = await queued(t);
  writeAccountSettings(world, {
    ...enabled(provider),
    accounts: [
      {
        id: "main",
        provider: "runpod",
        label: "Main",
        baseUrl: provider.url,
        ceiling: BETWEEN_THE_PRICES,
        enabled: true,
      },
    ],
  });
  await assertDeletedUnused(await runAs(world, person), world, provider, /the ceiling of account main is \$1\.0000/);
});

test("a machine whose price rose over the budget granted while it was asked for is deleted, and its cost is taken from the budget", async (t) => {
  const { world, provider } = await queued(t, { settings: { agentCap: 0 } });
  giveGrant(world.store, { amount: BETWEEN_THE_PRICES, hours: 1, by: "robin", ceilingLeft: 100 });
  await assertDeletedUnused(await runAs(world, agent), world, provider, /left of the \$1\.0000 granted/);
  const state = present(grantState(world.store));
  assert.equal(state.reserved, 0);
  assert.ok(state.spent > 0, "the seconds the machine existed are paid from the budget");
});

test("a rise that stays within the budget granted reserves the new price", async (t) => {
  const { world } = await queued(t, {
    behaviour: { ...risesAt(CREATE, 2), start_delay_ms: 60_000 },
    settings: { agentCap: 0, startTimeoutSeconds: 1 },
  });
  giveGrant(world.store, { amount: BETWEEN_THE_PRICES, hours: 1, by: "robin", ceilingLeft: 100 });
  const running = runAs(world, agent);
  const reservations = new Set<number>();
  const watch = setInterval(() => reservations.add(grantState(world.store)?.reserved ?? 0), 20);
  await running;
  clearInterval(watch);
  assert.ok(reservations.has(projectedCost(1, 2)), [...reservations].join(", "));
});

test("a rise that passes no limit keeps the machine, at its real price", async (t) => {
  const { world } = await queued(t, { behaviour: risesAt(CREATE, 2) });
  assert.equal((await runAs(world, agent)).ok, true);
  assert.equal(instanceRecords(world)[0]?.price_per_hour, 2);
});

test("a wait whose later attempt gets a machine over the cap deletes it and asks no more", async (t) => {
  const { world, provider } = await queued(t, {
    behaviour: { refuse_create: NO_STOCK, ...risesAt(CREATE, RISEN, 3, { refuse_create: null }) },
    settings: { agentCap: BETWEEN_THE_PRICES },
  });
  await assertDeletedUnused(await runAs(world, agent, true), world, provider, /over the agent cap/);
  assert.equal(creations(await provider.state()).length, 3);
});

test("a fallback type is not asked for after the first type's machine was over the cap", async (t) => {
  const { world, provider } = await queued(t, {
    settings: { agentCap: BETWEEN_THE_PRICES },
    rental: { fallback_gpus: [{ gpu_type: "NVIDIA Other 24", price_per_hour: 0.5 }] },
  });
  await assertDeletedUnused(await runAs(world, agent), world, provider, /over the agent cap/);
});

test("a price that rises while the worker's secrets are stored asks for no machine", async (t) => {
  const { world, provider } = await queued(t, {
    behaviour: risesAt(SECRET),
    settings: { agentCap: BETWEEN_THE_PRICES },
    rental: { secrets: { HF_TOKEN: "huggingface" } },
  });
  fakeKeychain(t, world.env);
  storeSecret(world.env, "huggingface", "Hugging Face token", "made-up-token");
  const report = await runAs(world, agent);
  assert.match(report.rentals[0]?.reason ?? "", /no instance was created: .*over the agent cap/);
  const state = await provider.state();
  assert.equal(creations(state).length, 0);
  assert.deepEqual(state.secrets, []);
});

test("a machine over a limit that is not deleted at the first request is asked to be deleted again", async (t) => {
  const { world, provider } = await queued(t, {
    behaviour: { ...risesAt(CREATE), refuse_deletes: 1 },
    settings: { agentCap: BETWEEN_THE_PRICES },
  });
  await assertDeletedUnused(await runAs(world, agent), world, provider, /over the agent cap/);
});

test("a machine over a limit that stays is said to be still there, and its record stays open", async (t) => {
  const { world, provider } = await queued(t, {
    behaviour: { ...risesAt(CREATE), refuse_delete: true },
    settings: { agentCap: BETWEEN_THE_PRICES },
  });
  const report = await runAs(world, agent);
  assert.equal(report.ok, false);
  assert.match(report.rentals[0]?.reason ?? "", /is not confirmed deleted and may still be billed/);
  assert.equal(instanceRecords(world)[0]?.deleted_at, null);
  assert.deepEqual((await provider.state()).posts, []);
});

test("a rise within the limits while the secrets are stored is on record, and sets the stop time, before the machine exists", async (t) => {
  const { world, provider } = await queued(t, {
    behaviour: { ...risesAt(SECRET, 2), create_delay_ms: 1500 },
    settings: { ceiling: BETWEEN_THE_PRICES },
    rental: { secrets: { HF_TOKEN: "huggingface" } },
  });
  fakeKeychain(t, world.env);
  storeSecret(world.env, "huggingface", "Hugging Face token", "made-up-token");
  const running = runAs(world, person);
  await until(async () => creations(await provider.state()).length === 1, "the request for a machine");
  assert.equal((await provider.state()).created.length, 0);
  const record = present(instanceRecords(world)[0]);
  assert.equal(record.price_per_hour, 2);
  assert.equal((await running).ok, true);
  const stopAt = Date.parse(String((await provider.state()).created[0]?.["stopAt"]));
  const halfAnHour = 1_800_000;
  assert.ok(
    Math.abs(stopAt - Date.parse(record.created_at) - halfAnHour) < 10_000,
    "1 USD lasts half an hour at 2 USD",
  );
});

test("a total the provider rounds is not a rise", async (t) => {
  const price = 0.7;
  assert.ok(price * 3 < 2.1, "the product is a little under the rounded total");
  const { world } = await queued(t, {
    behaviour: { prices: { [RTX_4090]: { secure: price, community: price } } },
    rental: { gpu_count: 3, max_price_per_hour: price },
  });
  const report = await runAs(world, person);
  assert.equal(report.ok, true, JSON.stringify(report.rentals));
});
