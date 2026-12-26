import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  creations,
  enabled,
  PRICE_PER_HOUR,
  projectedCost,
  type Provider,
  RTX_4090,
  rentalWorld,
  rentedBatch,
  rentedWorker,
  startProvider,
  writeSettings,
} from "../../core/test/rental/support.ts";
import { batch, CLI as CORE, cli, stage, started, tempDir, until, type World } from "../../core/test/runner/support.ts";
import { addToQueue } from "../../core/src/runner/queue.ts";
import { isHeld, runnerLockName } from "../../core/src/runner/lock.ts";
import { startDashboard } from "./dashboard-server.ts";

const LAUNCHER = join(import.meta.dirname, "..", "src", "launch.mjs");
const SECRET = "secret-for-start-by-name-tests";
const LISTED = 4;
const LOCAL = ["anvil", "lantern", "oil-lamp"];
const RENTED = ["barrel", "kettle"];
const COST_OF_ONE = projectedCost(1);
const nameOf = (asset: string) => `${asset}-1`;

type Ready = {
  batch: string;
  title: string;
  jobs: number;
  where: string[];
  rents: boolean;
  projected_cost: number | null;
  problem: string | null;
  command: string;
};
type Listed = { started: boolean; ready: Ready[]; projected_cost: number; next: { one: string; all_local: string } };
type Ran = { started: boolean; ok: boolean; ran: number; left: Ready[] };
type Side = { world: World; provider: Provider; config: string };

async function fiveReadyBatches(t: TestContext, more: object = {}): Promise<Side> {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider, { prices: { [RTX_4090]: PRICE_PER_HOUR }, ...more }));
  for (const asset of LOCAL)
    addToQueue(world.store, batch(world, nameOf(asset), [asset], [stage("concept")], { title: `The ${asset}` }));
  for (const asset of RENTED) addToQueue(world.store, rentedBatch(nameOf(asset), [asset]));
  const root = join(world.store, "..");
  writeFileSync(join(root, "secret"), SECRET);
  const config = join(root, "dashboard.json");
  const fleet = { command: [join(root, "bin", "fleet")], access: { secret_file: join(root, "secret") } };
  writeFileSync(config, JSON.stringify({ title: "Fixture", fleet }));
  world.env["XDG_STATE_HOME"] = join(root, "state");
  return { world, provider, config };
}

const typed = (world: World, argv: string[], env: NodeJS.ProcessEnv = {}) => {
  const done = spawnSync(process.execPath, argv, {
    env: { ...world.env, ...env },
    encoding: "utf8",
    timeout: 120_000,
  });
  return { code: done.status, stdout: done.stdout, stderr: done.stderr };
};

const COMMAND_LINES = [
  {
    name: "thurcast batch run",
    run: ({ world, config }: Side, ...more: string[]) =>
      typed(world, [LAUNCHER, "batch", "run", ...more, "--config", config, "--store", world.store]),
    named: (batch: string) => [batch],
    commandFor: (batch: string) => `thurcast batch run ${batch}`,
  },
  {
    name: "run of the core command line",
    run: ({ world }: Side, ...more: string[]) => typed(world, [CORE, "run", ...more, "--store", world.store]),
    named: (batch: string) => ["--batch", batch],
    commandFor: (batch: string) => `run --batch ${batch}`,
  },
];

const assetsStarted = (world: World) => [...new Set(started(world).map((job) => job.split("/")[0]))].sort();
const machinesAsked = async (provider: Provider) => creations(await provider.state()).length;
const near = (actual: number | null, expected: number) =>
  assert.ok(actual !== null && Math.abs(actual - expected) < 0.001, `${actual} is not about ${expected}`);
const namesOf = (rows: Ready[]) => rows.map(({ batch }) => batch).sort();
const parsed = <Report>({ stdout, stderr }: { stdout: string; stderr: string }): Report => {
  try {
    return JSON.parse(stdout) as Report;
  } catch {
    throw new Error(`not JSON: ${stdout}\n${stderr}`);
  }
};

for (const { name, run, named, commandFor } of COMMAND_LINES) {
  test(`${name} without a batch starts nothing and lists the five ready batches with the cost of two`, async (t) => {
    const at = await fiveReadyBatches(t);

    const done = run(at, "--json");

    assert.deepEqual(started(at.world), []);
    assert.equal(await machinesAsked(at.provider), 0);
    assert.equal(done.code, LISTED, done.stderr);
    const listed = parsed<Listed>(done);
    assert.equal(listed.started, false);
    assert.deepEqual(namesOf(listed.ready), [...LOCAL, ...RENTED].map(nameOf).sort());
    near(listed.projected_cost, 2 * COST_OF_ONE);
    for (const row of listed.ready) {
      const rents = RENTED.map(nameOf).includes(row.batch);
      assert.equal(row.rents, rents);
      assert.equal(row.jobs, 1);
      assert.equal(row.problem, null);
      assert.match(row.where.join(), rents ? /on a rented NVIDIA GeForce RTX 4090/ : /this machine/);
      near(row.projected_cost, rents ? COST_OF_ONE : 0);
      assert.ok(row.command.includes(commandFor(row.batch)), row.command);
    }
    assert.match(listed.next.all_local, /--all/);

    const text = run(at, ...(name.startsWith("thurcast") ? ["--text"] : []));
    assert.equal(text.code, LISTED);
    assert.match(text.stdout, /The oil-lamp.*1 job/);
    for (const { batch: listedName } of listed.ready) assert.ok(text.stdout.includes(`(${listedName}): `), text.stdout);
    assert.match(text.stdout, /about \$0\.1780 in all/);
    assert.match(text.stdout, /nothing was started/);
    assert.match(text.stdout, /--all/);
    assert.deepEqual(started(at.world), []);
  });

  test(`${name} --all starts the three local batches and names the two that rent`, async (t) => {
    const at = await fiveReadyBatches(t);

    const done = run(at, "--all", "--json");

    assert.equal(done.code, 0, done.stderr);
    const report = parsed<Ran>(done);
    assert.equal(report.started, true);
    assert.equal(report.ran, 3);
    assert.deepEqual(assetsStarted(at.world), LOCAL);
    assert.equal(await machinesAsked(at.provider), 0);
    assert.deepEqual(namesOf(report.left), RENTED.map(nameOf));
    for (const row of report.left) assert.ok(row.command.includes(commandFor(row.batch)), row.command);
  });

  test(`${name} starts one named rented batch and nothing else`, async (t) => {
    const at = await fiveReadyBatches(t);

    const done = run(at, ...named("kettle-1"), "--json");

    assert.equal(done.code, 0, done.stderr);
    assert.equal(parsed<Ran>(done).started, true);
    assert.equal(await machinesAsked(at.provider), 1);
    assert.deepEqual(started(at.world), []);
  });

  test(`${name} holds a named rented batch to the agent cap`, async (t) => {
    const at = await fiveReadyBatches(t, { agentCap: 0 });
    const done = run(at, ...named("kettle-1"), "--json");
    assert.equal(done.code, 1);
    assert.match(done.stdout, /may not rent this/);
    assert.equal(await machinesAsked(at.provider), 0);
  });

  test(`${name} refuses a batch name together with --all`, async (t) => {
    const at = await fiveReadyBatches(t);
    assert.equal(run(at, ...named("lantern-1"), "--all").code, 2);
    assert.deepEqual(started(at.world), []);
  });

  test(`${name} neither lists nor starts a batch on hold`, async (t) => {
    const at = await fiveReadyBatches(t);
    assert.equal(cli(at.world, "stop", "--batch", "anvil-1", "--reason", "a person releases it").code, 0);
    const listed = parsed<Listed>(run(at, "--json"));
    assert.equal(namesOf(listed.ready).includes("anvil-1"), false);
    assert.equal(run(at, "--all").code, 0);
    assert.deepEqual(assetsStarted(at.world), ["lantern", "oil-lamp"]);
  });

  test(`${name} without a batch says why a ready batch would be refused`, async (t) => {
    const at = await fiveReadyBatches(t, { ceiling: 0.01 });
    const rows = parsed<Listed>(run(at, "--json")).ready;
    assert.deepEqual(
      rows
        .filter(({ problem }) => /ceiling/.test(problem ?? ""))
        .map(({ batch }) => batch)
        .sort(),
      ["barrel-1", "kettle-1"],
    );
  });

  test(`${name} without a batch lists nothing on an empty queue, and still says that nothing started`, () => {
    const world = rentalWorld();
    const config = join(tempDir("empty-queue"), "dashboard.json");
    writeFileSync(config, JSON.stringify({ title: "Fixture" }));
    const done = run({ world, config, provider: undefined as never }, "--json");
    assert.equal(done.code, LISTED, done.stderr);
    assert.deepEqual(parsed<Listed>(done).ready, []);
  });
}

for (const { name, run } of COMMAND_LINES) {
  test(`${name} without a batch says that a cost is not known, not that a run would refuse it`, async (t) => {
    const at = await fiveReadyBatches(t, { prices: {} });
    const rented = parsed<Listed>(run(at, "--json")).ready.filter(({ rents }) => rents);
    assert.deepEqual(
      rented.map(({ projected_cost }) => projected_cost),
      [null, null],
    );
    const { stdout } = run(at, ...(name.startsWith("thurcast") ? ["--text"] : []));
    assert.match(stdout, /Shape for barrel \(barrel-1\): .*cost is not known: rentals\.prices has no price/);
    assert.match(stdout, /in all, without 2 whose cost is not known/);
    assert.doesNotMatch(stdout, /would refuse/);
  });

  test(`${name} without a batch says that an agent's run would be over the agent cap`, async (t) => {
    const rows = parsed<Listed>(run(await fiveReadyBatches(t, { agentCap: 0 }), "--json")).ready;
    for (const { rents, problem } of rows) assert.equal(/over the agent cap/.test(problem ?? ""), rents);
  });

  test(`${name} without a batch says that the bulk folder a rented batch needs is missing`, async (t) => {
    const at = await fiveReadyBatches(t);
    const bulk = join(at.world.store, "..", "not-mounted");
    at.world.env.BULK_ROOT = bulk;
    writeFileSync(at.config, JSON.stringify({ title: "Fixture", bulk }));
    const rows = parsed<Listed>(run(at, "--json")).ready;
    for (const { rents, problem } of rows) assert.equal(/bulk folder/.test(problem ?? ""), rents);
  });

  test(`${name} leaves out a finished rented batch when rentals are off, and names one with work left`, async (t) => {
    const at = await fiveReadyBatches(t);
    assert.equal(run(at, ...(name.startsWith("thurcast") ? ["kettle-1"] : ["--batch", "kettle-1"])).code, 0);
    writeSettings(at.world, { ...enabled(at.provider), enabled: false });
    const rentedIn = (rows: Ready[]) => rows.filter(({ rents }) => rents).map(({ batch: listedName }) => listedName);
    assert.deepEqual(rentedIn(parsed<Listed>(run(at, "--json")).ready), ["barrel-1"]);
    assert.deepEqual(rentedIn(parsed<Ran>(run(at, "--all", "--json")).left), ["barrel-1"]);
  });

  test(`${name} without a batch does not count a batch that is refused as ready`, async (t) => {
    const at = await fiveReadyBatches(t);
    mkdirSync(join(at.world.store, "anvil"), { recursive: true });
    writeFileSync(join(at.world.store, "anvil", "manifest.json"), JSON.stringify({ version: 1 }));
    const { stdout } = run(at, ...(name.startsWith("thurcast") ? ["--text"] : []));
    assert.match(stdout, /^refused {2}The anvil \(anvil-1\): /m);
    assert.match(stdout, /4 ready, 2 of them/);
  });
}

test("an agent session that leaves the batch out starts nothing", async (t) => {
  const { world, provider, config } = await fiveReadyBatches(t);
  const argv = [LAUNCHER, "batch", "run", "--json", "--config", config, "--store", world.store];
  assert.equal(typed(world, [...argv, "--session", "lantern-chat"]).code, LISTED);
  assert.equal(typed(world, argv, { FLEET_TASK: "lantern-builder" }).code, LISTED);
  assert.deepEqual(started(world), []);
  assert.equal(await machinesAsked(provider), 0);
});

type Plan = {
  batches: number;
  jobs: number;
  rental: { projected: number } | null;
  by_name: Ready[];
  problems: string[];
};

async function page(t: TestContext, { world, config }: Side) {
  const { server, base } = await startDashboard(["--config", config, "--store", world.store], { env: world.env });
  t.after(() => server.kill());
  return (body: object) =>
    fetch(`${base}/api/runs/start`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Thurcast-Fleet": "1",
        "X-Thurcast-Secret": SECRET,
        Origin: base,
      },
      body: JSON.stringify(body),
    });
}

test("the page's start without a batch starts no rented work, and its plan names what it leaves", async (t) => {
  const at = await fiveReadyBatches(t, { agentCap: 0 });
  const start = await page(t, at);

  const plan = (await (await start({ dry_run: true })).json()) as Plan;
  assert.equal(plan.batches, 3);
  assert.equal(plan.jobs, 3);
  assert.equal(plan.rental, null);
  assert.deepEqual(namesOf(plan.by_name), RENTED.map(nameOf));
  for (const { problem } of plan.by_name) assert.equal(problem, null);

  const answer = await start({});
  assert.equal(answer.status, 200, await answer.text());
  await until(() => started(at.world).length === 3, "the three local batches");
  await until(() => !isHeld(runnerLockName(at.world.store)), "the run to end");
  assert.deepEqual(assetsStarted(at.world), LOCAL);
  assert.equal(await machinesAsked(at.provider), 0);

  const nothingLocal = await start({});
  assert.equal(nothingLocal.status, 409);
  assert.equal(await machinesAsked(at.provider), 0);
});

test("the page starts one rented batch by its name and nothing else", async (t) => {
  const at = await fiveReadyBatches(t);
  const start = await page(t, at);
  const plan = (await (await start({ dry_run: true, batch: "kettle-1" })).json()) as Plan;
  assert.equal(plan.batches, 1);
  near(plan.rental?.projected ?? null, COST_OF_ONE);
  assert.equal((await start({ batch: "kettle-1" })).status, 200);
  await until(async () => (await machinesAsked(at.provider)) === 1, "the machine");
  await until(() => !isHeld(runnerLockName(at.world.store)), "the run to end");
  assert.equal(await machinesAsked(at.provider), 1);
  assert.deepEqual(started(at.world), []);
});

test("the plan of one named batch counts only the machines it may rent", async (t) => {
  const at = await fiveReadyBatches(t, { ceiling: 5, prices: { [RTX_4090]: PRICE_PER_HOUR, "NVIDIA Dear 80": 1000 } });
  addToQueue(
    at.world.store,
    rentedBatch(
      "bell-1",
      ["bell"],
      {},
      {
        workers: { fits: rentedWorker(), dear: rentedWorker({ gpu_type: "NVIDIA Dear 80" }) },
        stages: [
          stage("shape", { worker: "fits", placement: "rented" }),
          stage("texture", { worker: "dear", placement: "rented" }),
        ],
      },
    ),
  );
  const plan = (await (await (await page(t, at))({ dry_run: true, batch: "bell-1" })).json()) as Plan;
  assert.equal(plan.jobs, 1);
  near(plan.rental?.projected ?? null, COST_OF_ONE);
  assert.match(plan.problems.join(), /batch bell-1 rents no machine for texture: .*ceiling/);
});
