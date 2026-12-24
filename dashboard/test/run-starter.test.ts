import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  creations,
  enabled,
  instanceRecords,
  PRICE_PER_HOUR,
  type Provider,
  RTX_4090,
  rentalWorld,
  rentedBatch,
  startProvider,
  writeSettings,
} from "../../core/test/rental/support.ts";
import {
  addBatch,
  batch,
  fakeWorker,
  makeWorld,
  stage,
  until,
  type World,
  workerNotes,
} from "../../core/test/runner/support.ts";
import { startDashboard } from "./dashboard-server.ts";

const CLI = join(import.meta.dirname, "..", "src", "launch.mjs");
const VARIABLE = "THURCAST_RUN_STARTED_BY";
const SECRET = "secret-for-run-starter-tests";

function configured(world: World): string {
  const root = join(world.store, "..");
  const secretFile = join(root, "secret");
  writeFileSync(secretFile, SECRET);
  const config = join(root, "dashboard.json");
  const fleet = { command: [join(root, "bin", "fleet")], access: { secret_file: secretFile } };
  writeFileSync(config, JSON.stringify({ title: "Fixture", fleet }));
  world.env.XDG_STATE_HOME = join(root, "state");
  return config;
}

async function dashboardOf(t: TestContext, world: World, env: NodeJS.ProcessEnv = {}): Promise<string> {
  const { server, base } = await startDashboard(["--config", configured(world), "--store", world.store], {
    env: { ...world.env, ...env },
  });
  t.after(() => server.kill());
  return base;
}

const startOnThePage = (base: string, more: Record<string, string> = {}) =>
  fetch(`${base}/api/runs/start`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Thurcast-Fleet": "1",
      "X-Thurcast-Secret": SECRET,
      Origin: base,
      ...more,
    },
    body: "{}",
  });

async function rentedWork(t: TestContext) {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider, { agentCap: 0, prices: { [RTX_4090]: PRICE_PER_HOUR } }));
  const added = addBatch(world, rentedBatch("b1", ["crate"]));
  assert.equal(added.code, 0, added.stderr);
  return { world, provider };
}

function batchRun(world: World, env: NodeJS.ProcessEnv, ...more: string[]) {
  const config = configured(world);
  return spawnSync(process.execPath, [CLI, "batch", "run", ...more, "--config", config, "--store", world.store], {
    env: { ...world.env, ...env },
    encoding: "utf8",
    timeout: 60_000,
  });
}

const asked = async (provider: Provider) => creations(await provider.state()).length;

test("a run a person starts on the page rents with the cap at 0, and its record names them", async (t) => {
  const { world, provider } = await rentedWork(t);
  const base = await dashboardOf(t, world);
  const started = await startOnThePage(base);
  assert.equal(started.status, 200, await started.text());
  await until(() => Boolean(instanceRecords(world)[0]?.deleted_at), "the machine to be rented and deleted");
  assert.equal(await asked(provider), 1);
  assert.deepEqual(instanceRecords(world)[0]?.started_by, { kind: "person", who: "secret" });
});

test("a start whose request names a Fleet Task starts nothing", async (t) => {
  const { world, provider } = await rentedWork(t);
  const base = await dashboardOf(t, world);
  assert.equal((await startOnThePage(base, { "x-thurcast-task": "crate-builder" })).status, 403);
  assert.equal(await asked(provider), 0);
});

test("the variable beside an agent's sign, empty, or naming no known person is an agent's run", async (t) => {
  const { world, provider } = await rentedWork(t);
  const attempts: [NodeJS.ProcessEnv, string[], RegExp][] = [
    [{ [VARIABLE]: "secret", FLEET_TASK: "crate-builder" }, [], /Fleet Task crate-builder may not rent this/],
    [{ [VARIABLE]: "secret" }, ["--session", "lantern"], /session lantern may not rent this/],
    [{ [VARIABLE]: "" }, [], /an agent on the command line may not rent this/],
    [{ [VARIABLE]: "somebody" }, [], /an agent on the command line may not rent this/],
    [{}, [], /an agent on the command line may not rent this/],
  ];
  for (const [env, more, reason] of attempts) {
    const ran = batchRun(world, env, ...more);
    assert.equal(ran.status, 1, ran.stderr);
    assert.match(ran.stdout, reason);
  }
  assert.equal(await asked(provider), 0);
  assert.deepEqual(instanceRecords(world), []);
});

function fleetThatKeepsItsEnvironment(world: World): string {
  const log = join(world.store, "..", "fleet-environment");
  writeFileSync(join(world.store, "..", "bin", "fleet"), `#!/bin/sh\n/usr/bin/env >> '${log}'\n`, { mode: 0o755 });
  return log;
}

function assertDoesNotNameTheStarter(environment: string) {
  const seen = readFileSync(environment, "utf8");
  assert.match(seen, /^PATH=/m);
  assert.doesNotMatch(seen, new RegExp(VARIABLE));
}

test("a worker and an event of a run started on the page do not see who started it", async (t) => {
  const world = makeWorld();
  const seenByFleet = fleetThatKeepsItsEnvironment(world);
  const seenByTheWorker = join(world.store, "..", "worker-environment");
  const worker = fakeWorker(world);
  const argv = ["/bin/sh", "-c", `/usr/bin/env > '${seenByTheWorker}'; exec "$@"`, "sh", ...worker.transport.argv];
  const workers = { fake: { ...worker, transport: { ...worker.transport, argv } } };
  const added = addBatch(world, batch(world, "b1", ["crate"], [stage("concept")], { workers }));
  assert.equal(added.code, 0, added.stderr);
  const base = await dashboardOf(t, world);
  const started = await startOnThePage(base);
  assert.equal(started.status, 200, await started.text());
  await until(() => workerNotes(world).some(({ event }) => event === "end"), "the worker to end");
  await until(() => existsSync(seenByFleet), "an event to be published");
  assertDoesNotNameTheStarter(seenByTheWorker);
  assertDoesNotNameTheStarter(seenByFleet);
});

test("a dashboard started with the variable set does not hand it to the Fleet commands and sessions it opens", async (t) => {
  const world = makeWorld();
  const seenByFleet = fleetThatKeepsItsEnvironment(world);
  const base = await dashboardOf(t, world, { [VARIABLE]: "secret" });
  await fetch(`${base}/api/fleet`);
  assertDoesNotNameTheStarter(seenByFleet);
});
