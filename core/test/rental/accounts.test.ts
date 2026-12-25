import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunReport } from "../../src/runner/runner.ts";
import { addBatch, cliJson, cliStart, readManifestJson, stage, until, type World } from "../runner/support.ts";
import {
  type Account,
  creations,
  enabled,
  fakeKeychain,
  instanceRecords,
  projectedCost,
  type Provider,
  rentalWorld,
  rentedBatch,
  startProvider,
  writeAccountSettings,
  writeSettings,
} from "./support.ts";

type AccountStatus = { id: string; provider: string; enabled: boolean; ceiling: number | null; spent: number };
type RentalStatus = { enabled: boolean; ceiling: number | null; spent: number; accounts: AccountStatus[] };

const SECOND_KEY = "second-test-key";
const SETTINGS = { enabled: true, ceiling: 100, agentCap: 100, pollMs: 10 };

const account = (id: string, provider: Provider, more: Partial<Account> = {}): Account => ({
  id,
  provider: "runpod",
  label: id,
  baseUrl: provider.url,
  enabled: true,
  ...more,
});

async function twoAccounts(t: Parameters<typeof startProvider>[0], first: Parameters<typeof startProvider>[1] = {}) {
  const world = rentalWorld();
  const keychain = fakeKeychain(t, world.env);
  keychain.seed(
    ["service", "thurcast-test", "kind", "rental-account", "provider", "runpod", "account", "spare"],
    SECOND_KEY,
  );
  const main = await startProvider(t, first);
  const spare = await startProvider(t, {}, SECOND_KEY);
  return { world, main, spare };
}

function runs(world: World) {
  const run = cliJson<RunReport>(world, "run");
  assert.equal(run.code, 0, run.stderr + JSON.stringify(run.report));
}

const statusOf = (world: World) => cliJson<RentalStatus>(world, "rentals").report;

test("a creation the first account refuses is served by the second, and spend is recorded per account", async (t) => {
  const { world, main, spare } = await twoAccounts(t, {
    refuse_create: { status: 402, detail: "insufficient balance" },
  });
  writeAccountSettings(world, {
    ...SETTINGS,
    accounts: [account("main", main), account("spare", spare)],
    order: ["main", "spare"],
  });
  addBatch(world, rentedBatch("b1", ["anvil", "barrel"]));

  const run = cliJson<RunReport>(world, "run");

  assert.equal(run.code, 0, run.stderr + JSON.stringify(run.report));
  assert.equal(creations(await main.state()).length, 1);
  assert.equal(creations(await spare.state()).length, 1);
  const served = instanceRecords(world).filter((record) => record.ended === "drained");
  assert.deepEqual(
    served.map((record) => [record.provider, record.account]),
    [["runpod", "spare"]],
  );
  assert.equal(readManifestJson(world, "anvil").rounds.r1?.stages.shape?.run?.where?.account, "spare");
  const status = statusOf(world);
  const spentBy = Object.fromEntries(status.accounts.map((each) => [each.id, each.spent]));
  assert.equal(spentBy["main"], 0);
  assert.ok((spentBy["spare"] ?? 0) > 0, JSON.stringify(status));
  assert.equal(status.spent, spentBy["spare"]);
});

test("an account whose own ceiling the batch would pass is passed over for the next one in the order", async (t) => {
  const { world, main, spare } = await twoAccounts(t);
  writeAccountSettings(world, {
    ...SETTINGS,
    accounts: [account("main", main, { ceiling: projectedCost(1) / 2 }), account("spare", spare)],
    order: ["main", "spare"],
  });
  addBatch(world, rentedBatch("b1", ["anvil"]));

  runs(world);
  assert.deepEqual(creations(await main.state()), []);
  assert.equal(creations(await spare.state()).length, 1);
});

test("the order decides which account is asked first", async (t) => {
  const { world, main, spare } = await twoAccounts(t);
  writeAccountSettings(world, {
    ...SETTINGS,
    accounts: [account("main", main), account("spare", spare)],
    order: ["spare", "main"],
  });
  addBatch(world, rentedBatch("b1", ["anvil"]));

  runs(world);
  assert.deepEqual(creations(await main.state()), []);
  assert.equal(creations(await spare.state()).length, 1);
});

test("a stage that names an account asks only that account", async (t) => {
  const { world, main, spare } = await twoAccounts(t, {
    refuse_create: { status: 402, detail: "insufficient balance" },
  });
  writeAccountSettings(world, {
    ...SETTINGS,
    accounts: [account("main", main), account("spare", spare)],
    order: ["main", "spare"],
  });
  addBatch(
    world,
    rentedBatch(
      "b1",
      ["anvil"],
      {},
      { stages: [stage("shape", { worker: "gpu", placement: "rented", account: "main" })] },
    ),
  );

  const run = cliJson<RunReport>(world, "run");

  assert.equal(run.code, 1);
  assert.match(run.report.rentals[0]?.reason ?? "", /402.*insufficient balance/);
  assert.deepEqual(creations(await spare.state()), []);
});

test("the store ceiling stops every account", async (t) => {
  const { world, main, spare } = await twoAccounts(t);
  writeAccountSettings(world, {
    ...SETTINGS,
    ceiling: projectedCost(2) / 2,
    accounts: [account("main", main), account("spare", spare)],
    order: ["main", "spare"],
  });
  addBatch(world, rentedBatch("b1", ["anvil", "barrel"]));

  const run = cliJson<RunReport>(world, "run");

  assert.equal(run.code, 1);
  assert.match(run.report.rentals[0]?.reason ?? "", /rentals\.ceiling/);
  assert.doesNotMatch(run.report.rentals[0]?.reason ?? "", /account spare/);
  assert.deepEqual(
    (await spare.state()).requests.filter((request) => request.path.includes("/catalog/")),
    [],
  );
  assert.deepEqual(creations(await main.state()), []);
  assert.deepEqual(creations(await spare.state()), []);
});

test("a version 2 settings file reads as one RunPod account, rents through it and writes records without an account", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider));
  addBatch(world, rentedBatch("b1", ["anvil"]));

  runs(world);
  assert.deepEqual(
    instanceRecords(world).map((record) => [record.provider, record.account]),
    [["runpod", undefined]],
  );
  const status = statusOf(world);
  assert.deepEqual(
    status.accounts.map(({ id, provider, enabled, ceiling }) => ({ id, provider, enabled, ceiling })),
    [{ id: "runpod", provider: "runpod", enabled: true, ceiling: null }],
  );
  assert.equal(status.accounts[0]?.spent, status.spent);
});

test("while a batch runs, the watchdog does not delete its instance through another account that reaches the same provider", async (t) => {
  const world = rentalWorld();
  const keychain = fakeKeychain(t, world.env);
  keychain.seed(
    ["service", "thurcast-test", "kind", "rental-account", "provider", "runpod", "account", "spare"],
    "test-key",
  );
  const shared = await startProvider(t);
  writeAccountSettings(world, {
    ...SETTINGS,
    accounts: [account("main", shared), account("spare", shared)],
    order: ["main", "spare"],
  });
  addBatch(
    world,
    rentedBatch(
      "b1",
      ["anvil", "barrel"],
      { sleep_ms: 3000 },
      {
        stages: [stage("shape", { worker: "gpu", placement: "rented", account: "spare", params: { sleep_ms: 3000 } })],
      },
    ),
  );
  const runner = cliStart(world, "run");
  t.after(() => runner.child.kill("SIGKILL"));
  await until(async () => (await shared.state()).posts.length === 1, "the first job to reach the instance");

  const watchdog = cliJson<{ deleted: unknown[] }>(world, "rentals", "watchdog");

  assert.equal(watchdog.code, 0, watchdog.stderr);
  assert.deepEqual(watchdog.report.deleted, []);
  assert.equal((await shared.state()).pods.length, 1);
});

test("the watchdog lists every account, so an instance left in one that is not first and has no open record is deleted", async (t) => {
  const { world, main, spare } = await twoAccounts(t);
  writeAccountSettings(world, {
    ...SETTINGS,
    accounts: [account("main", main), account("spare", spare)],
    order: ["main", "spare"],
  });
  addBatch(
    world,
    rentedBatch(
      "b1",
      ["anvil"],
      {},
      { stages: [stage("shape", { worker: "gpu", placement: "rented", account: "spare" })] },
    ),
  );
  runs(world);
  const [record] = instanceRecords(world);
  await spare.seedPod(`${record?.name ?? ""}-left`);

  const watchdog = cliJson<{ deleted: { name: string }[] }>(world, "rentals", "watchdog");

  assert.equal(watchdog.code, 0, watchdog.stderr);
  assert.deepEqual(
    watchdog.report.deleted.map((each) => each.name),
    [`${record?.name ?? ""}-left`],
  );
  assert.deepEqual((await spare.state()).pods, []);
});

test("the watchdog reports a listing failure for every keyed account, not only the first in the order", async (t) => {
  const { world, main } = await twoAccounts(t);
  writeAccountSettings(world, {
    ...SETTINGS,
    accounts: [account("main", main), { ...account("spare", main), baseUrl: "http://127.0.0.1:9" }],
    order: ["main", "spare"],
  });

  const watchdog = cliJson<{ deleted: unknown[] }>(world, "rentals", "watchdog");

  assert.notEqual(watchdog.code, 0);
  assert.match(watchdog.stderr, /spare/);
});

test("the watchdog stays quiet about a keyless account that is not first", async (t) => {
  const world = rentalWorld();
  fakeKeychain(t, world.env);
  const main = await startProvider(t);
  writeAccountSettings(world, {
    ...SETTINGS,
    accounts: [account("main", main), { ...account("unkeyed", main), baseUrl: "http://127.0.0.1:9" }],
    order: ["main", "unkeyed"],
  });

  const watchdog = cliJson<{ deleted: unknown[] }>(world, "rentals", "watchdog");

  assert.equal(watchdog.code, 0, watchdog.stderr);
});
