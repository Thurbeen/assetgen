import assert from "node:assert/strict";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { RunReport } from "../../src/runner/runner.ts";
import {
  addBatch,
  cli,
  cliJson,
  cliStart,
  fakeWorker,
  readManifestJson,
  stage,
  until,
  type World,
} from "../runner/support.ts";
import {
  creations,
  enabled,
  instanceRecords,
  PRICE_PER_HOUR,
  present,
  projectedCost,
  readJsonFile,
  rentalWorld,
  rentedBatch,
  RTX_4090,
  startProvider,
  writeSettings,
} from "./support.ts";

const stateOf = (world: World, asset: string) => readManifestJson(world, asset).rounds["r1"]?.stages["shape"]?.state;

type RentalStatus = {
  enabled: boolean;
  ceiling: number | null;
  spent: number;
  remaining: number | null;
  open: { name: string }[];
};

const LONG_ENOUGH_TO_SEND_A_PIECE_BACK_MS = 2000;

test("with rentals disabled a rented batch creates nothing and the message names rentals.enabled", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, { baseUrl: provider.url, ceiling: 100 });
  assert.equal(addBatch(world, rentedBatch("b1", ["anvil", "barrel"])).code, 0);

  const run = cliJson<RunReport>(world, "run");

  assert.equal(run.code, 1);
  assert.match(run.report.refused[0]?.reason ?? "", /rentals\.enabled is not true in _pipeline\/settings\.json/);
  assert.deepEqual((await provider.state()).requests, []);
  assert.equal(existsSync(join(world.store, "anvil")), false);
});

test("with no ceiling a rented batch creates nothing and the message names rentals.ceiling", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, { enabled: true, baseUrl: provider.url });
  addBatch(world, rentedBatch("b1", ["anvil"]));

  const run = cliJson<RunReport>(world, "run");

  assert.equal(run.code, 1);
  assert.match(run.report.refused[0]?.reason ?? "", /rentals\.ceiling is not set in _pipeline\/settings\.json/);
  assert.deepEqual((await provider.state()).requests, []);
});

test("with no settings file at all a rented batch is refused and names rentals.enabled", () => {
  const world = rentalWorld();
  addBatch(world, rentedBatch("b1", ["anvil"]));
  assert.match(cliJson<RunReport>(world, "run").report.refused[0]?.reason ?? "", /rentals\.enabled/);
});

test("with rentals enabled and a ceiling the queue drains on one instance, which is deleted", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider));
  addBatch(world, rentedBatch("b1", ["anvil", "barrel", "crate"]));

  const run = cliJson<RunReport>(world, "run");

  assert.equal(run.code, 0, run.stderr + JSON.stringify(run.report));
  for (const asset of ["anvil", "barrel", "crate"]) assert.equal(stateOf(world, asset), "checked");
  const state = await provider.state();
  assert.deepEqual(state.pods, []);
  assert.equal(creations(state).length, 1);
  assert.equal(state.requests.filter((request) => request.method === "DELETE" && request.status === 204).length, 1);
  assert.equal(state.completed.length, 3);
  assert.equal(new Set(state.posts.map((post) => post.pod)).size, 1);
  const [rental] = run.report.rentals;
  assert.equal(rental?.outcome, "drained");
  assert.equal(rental?.jobs, 3);
  const [record] = instanceRecords(world);
  assert.equal(record?.ended, "drained");
  assert.equal(record?.price_per_hour, PRICE_PER_HOUR);
  assert.notEqual(record?.deleted_at, null);
  assert.equal(cli(world, "verify").code, 0);
});

test("the instance is created with the worker's image, GPU type, port and volume", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t, { never_start: true });
  writeSettings(world, enabled(provider, { startTimeoutSeconds: 0.2 }));
  const batch = rentedBatch("b1", ["anvil"]);
  const rental = batch.workers["gpu"]?.rental;
  if (rental)
    Object.assign(rental, {
      gpu_count: 2,
      disk_gb: 40,
      cloud: "COMMUNITY",
      volume: { id: "vol-1", path: "/weights" },
      env: { HF_HOME: "/weights/hf" },
      command: ["bash", "-c", "serve"],
      min_ram_gb: 96,
    });
  addBatch(world, batch);

  const run = cliJson<RunReport>(world, "run");

  const state = await provider.state();
  assert.deepEqual(state.pods, []);
  assert.equal(run.report.rentals[0]?.outcome, "refused");
  assert.match(run.report.rentals[0]?.reason ?? "", /did not start within 0\.2 s/);
  assert.equal(state.requests.find((request) => request.method === "POST")?.status, 201);
  const [{ name, stopAt, ...created } = { name: "", stopAt: "" }] = state.created;
  assert.ok(Date.parse(String(stopAt)) > Date.now());
  assert.match(String(name), /^thurcast-[0-9a-f]{12}-b1-gpu-/);
  assert.deepEqual(created, {
    image: "ghcr.io/example/shape:1",
    gpu: { id: RTX_4090, count: 2, minRamPerGpu: 48 },
    args: '{"cmd":["bash","-c","serve"]}',
    cloud: "COMMUNITY",
    ports: ["8188/tcp"],
    disk: 40,
    env: { HF_HOME: "/weights/hf" },
    mounts: { network: [{ volumeId: "vol-1", path: "/weights" }] },
  });
  assert.equal(instanceRecords(world)[0]?.ended, "start-timeout");
});

test("creation is refused when the projected cost alone passes the ceiling, and the batch reports what remains", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  const projected = projectedCost(3);
  writeSettings(world, enabled(provider, { ceiling: projected - 0.01 }));
  addBatch(world, rentedBatch("b1", ["anvil", "barrel", "crate"]));

  const run = cliJson<RunReport>(world, "run");

  assert.equal(run.code, 1);
  assert.deepEqual(creations(await provider.state()), []);
  const [rental] = run.report.rentals;
  assert.equal(rental?.outcome, "refused");
  assert.equal(rental?.remaining, 3);
  assert.match(rental?.reason ?? "", new RegExp(`projects \\$${projected.toFixed(4)}`));
  assert.match(rental?.reason ?? "", /rentals\.ceiling/);
  assert.equal(run.report.waiting.length, 3);
  assert.deepEqual(run.report.batches, [{ name: "b1", state: "waiting" }]);
});

test("creation is refused once what is spent plus the projection passes the ceiling", async (t) => {
  const world = rentalWorld();
  const costly = 3600 * 50;
  const provider = await startProvider(t, { prices: { [RTX_4090]: { secure: costly, community: costly } } });
  writeSettings(world, enabled(provider, { ceiling: 1e9, agentCap: 1e9 }));
  addBatch(world, rentedBatch("b1", ["anvil"], { sleep_ms: 100 }));
  assert.equal(cliJson<RunReport>(world, "run").code, 0);
  const { spent } = cliJson<RentalStatus>(world, "rentals").report;
  assert.ok(spent > 0, `spent ${spent}`);
  const [record] = instanceRecords(world);
  const billedSeconds = (Date.parse(record?.deleted_at ?? "") - Date.parse(record?.created_at ?? "")) / 1000;
  assert.ok(Math.abs(spent - (billedSeconds * costly) / 3600) < 1e-6, `spent ${spent} for ${billedSeconds} s`);

  const projected = projectedCost(2, costly);
  writeSettings(world, enabled(provider, { ceiling: projected + spent / 2, agentCap: 1e9 }));
  addBatch(world, rentedBatch("b2", ["barrel", "crate"]));
  const refused = cliJson<RunReport>(world, "run", "--batch", "b2");

  assert.equal(refused.code, 1);
  assert.equal(creations(await provider.state()).length, 1);
  assert.equal(refused.report.rentals[0]?.outcome, "refused");
  assert.equal(refused.report.rentals[0]?.remaining, 2);

  writeSettings(world, enabled(provider, { ceiling: projected + spent * 2 + 1e6, agentCap: 1e9 }));
  assert.equal(cliJson<RunReport>(world, "run", "--batch", "b2").code, 0);
  assert.equal(creations(await provider.state()).length, 2);
});

test("a provider that refuses the creation leaves nothing behind and the batch says why", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t, { refuse_create: { status: 402, detail: "insufficient balance" } });
  writeSettings(world, enabled(provider));
  addBatch(world, rentedBatch("b1", ["anvil", "barrel"]));

  const run = cliJson<RunReport>(world, "run");

  assert.equal(run.code, 1);
  assert.equal(run.report.rentals[0]?.outcome, "refused");
  assert.match(run.report.rentals[0]?.reason ?? "", /402.*insufficient balance/);
  assert.equal(run.report.rentals[0]?.remaining, 2);
  assert.deepEqual((await provider.state()).pods, []);
  assert.equal(cliJson<RentalStatus>(world, "rentals").report.spent, 0);
});

test("a slow start is waited for and counted as start-up seconds", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t, { start_delay_ms: 300 });
  writeSettings(world, enabled(provider));
  addBatch(world, rentedBatch("b1", ["anvil"]));

  const run = cliJson<RunReport>(world, "run");

  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual((await provider.state()).pods, []);
  const record = readJsonFile<{ split: { startup: number } }>(
    join(world.store, "_pipeline", "rentals", "batches", "b1.json"),
  );
  assert.ok(record.split.startup >= 0.3, `start-up ${record.split.startup}`);
});

test("an instance left by a killed runner is deleted by the watchdog, and an instance of someone else is not", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider));
  await provider.seedPod("someone-elses-pod");
  addBatch(world, rentedBatch("b1", ["anvil", "barrel"], { sleep_ms: 5000 }));
  const runner = cliStart(world, "run");
  await until(async () => (await provider.state()).posts.length === 1, "the first job to reach the instance");
  runner.child.kill("SIGKILL");
  await runner.exited;
  assert.equal((await provider.state()).pods.length, 2);

  const watchdog = cliJson<{ deleted: { name: string; reason: string }[] }>(world, "rentals", "watchdog");

  assert.equal(watchdog.code, 0, watchdog.stderr);
  assert.equal(watchdog.report.deleted.length, 1);
  assert.deepEqual(
    (await provider.state()).pods.map((pod) => pod.name),
    ["someone-elses-pod"],
  );
  const [record] = instanceRecords(world);
  assert.equal(record?.ended, "watchdog");
  assert.notEqual(record?.deleted_at, null);
});

test("the next run deletes the instance a killed runner left before it rents again", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider));
  addBatch(world, rentedBatch("b1", ["anvil"], { sleep_ms: 400 }));
  const runner = cliStart(world, "run");
  await until(async () => (await provider.state()).posts.length === 1, "the job to reach the instance");
  runner.child.kill("SIGKILL");
  await runner.exited;

  const run = cliJson<RunReport>(world, "run");

  assert.equal(run.code, 0, run.stderr);
  const state = await provider.state();
  assert.deepEqual(state.pods, []);
  assert.equal(creations(state).length, 2);
  assert.deepEqual(
    instanceRecords(world)
      .map((record) => record.ended)
      .sort(),
    ["drained", "watchdog"],
  );
  assert.equal(stateOf(world, "anvil"), "checked");
});

test("an instance older than rentals.maxInstanceSeconds is deleted by the watchdog while its runner hangs", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider, { maxInstanceSeconds: 2 }));
  addBatch(world, rentedBatch("b1", ["anvil"], { sleep_ms: 60_000 }));
  const runner = cliStart(world, "run");
  await until(async () => (await provider.state()).posts.length === 1, "the job to reach the instance");
  runner.child.kill("SIGSTOP");
  await new Promise((resolve) => setTimeout(resolve, 2000));

  const watchdog = cliJson<{ deleted: { name: string; reason: string }[] }>(world, "rentals", "watchdog");
  runner.child.kill("SIGCONT");

  assert.match(watchdog.report.deleted[0]?.reason ?? "", /older than rentals\.maxInstanceSeconds/);
  assert.deepEqual((await provider.state()).pods, []);
  assert.equal(await runner.exited, 1);
});

test("an interruption mid-batch loses one job, and after a restart no finished job runs again", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t, { interrupt_on_post: 2 });
  writeSettings(world, enabled(provider));
  addBatch(world, rentedBatch("b1", ["anvil", "barrel", "crate"], { sleep_ms: LONG_ENOUGH_TO_SEND_A_PIECE_BACK_MS }));

  const first = cliJson<RunReport>(world, "run");

  assert.equal(first.code, 1);
  assert.deepEqual(
    first.report.failed.map((job) => job.asset),
    ["barrel"],
  );
  assert.match(first.report.failed[0]?.error ?? "", /the rented instance .* was interrupted/);
  assert.deepEqual(
    first.report.waiting.map((job) => job.asset),
    ["crate"],
  );
  assert.equal(first.report.rentals[0]?.outcome, "interrupted");
  assert.equal(stateOf(world, "anvil"), "checked");
  assert.deepEqual((await provider.state()).pods, []);
  assert.equal(instanceRecords(world)[0]?.ended, "interrupted");

  await provider.behave({ interrupt_on_post: 0 });
  const second = cliJson<RunReport>(world, "run");

  assert.equal(second.code, 0, second.stderr);
  const state = await provider.state();
  assert.deepEqual(
    state.posts.map((post) => post.asset),
    ["anvil", "barrel", "crate", "barrel", "crate"],
  );
  assert.deepEqual(
    state.completed.map((job) => job.asset),
    ["anvil", "barrel", "crate"],
  );
  assert.equal(second.report.ran, 2);
  assert.equal(second.report.skipped, 1);
  for (const asset of ["anvil", "barrel", "crate"]) assert.equal(stateOf(world, asset), "checked");
  assert.deepEqual(state.pods, []);

  const third = cliJson<RunReport>(world, "run");
  assert.equal(third.report.ran, 0);
  assert.equal((await provider.state()).posts.length, 5);
  assert.equal(creations(await provider.state()).length, 2);
});

test("an instance the provider terminated is noticed the same way", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t, { interrupt_on_post: 1, interrupt_status: "TERMINATED" });
  writeSettings(world, enabled(provider));
  addBatch(world, rentedBatch("b1", ["anvil", "barrel"], { sleep_ms: 200 }));

  const run = cliJson<RunReport>(world, "run");

  assert.deepEqual(
    run.report.failed.map((job) => job.asset),
    ["anvil"],
  );
  assert.equal(run.report.rentals[0]?.outcome, "interrupted");
  assert.equal(instanceRecords(world)[0]?.ended, "interrupted");
});

test("a job the worker fails does not end the rental: the other jobs run on the same instance", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider));
  const batch = rentedBatch("b1", ["anvil", "barrel"]);
  batch.assets[0] = { id: "anvil", kind: "prop", params: { shape: { fail: "out of memory" } } };
  addBatch(world, batch);

  const run = cliJson<RunReport>(world, "run");

  assert.deepEqual(
    run.report.failed.map((job) => job.error),
    ["out of memory"],
  );
  assert.equal(stateOf(world, "barrel"), "checked");
  assert.equal(creations(await provider.state()).length, 1);
  assert.equal(run.report.rentals[0]?.outcome, "drained");
});

test("no instance is created until every job of the rented stage is queued", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider));
  const batch = rentedBatch("b1", ["anvil", "barrel"]);
  batch.workers["local"] = {
    transport: { kind: "http", url: "http://127.0.0.1:9", poll_ms: 5 },
    tool: { name: "down", version: "1.0.0" },
    image: null,
    variants: { default: { min_vram_mib: 0 } },
  };
  batch.stages = [
    { stage: "concept", worker: "local", needs: [], params: {}, gate: "checks", placement: "local" },
    { ...present(batch.stages[0]), needs: ["concept"] },
  ];
  addBatch(world, batch);

  const run = cliJson<RunReport>(world, "run");

  assert.deepEqual(creations(await provider.state()), []);
  assert.equal(run.report.failed.length, 2);
  assert.deepEqual(run.report.rentals, []);
});

test("the instance stays for the idle window and is deleted when it ends", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider, { idleWindowSeconds: 0.4 }));
  addBatch(world, rentedBatch("b1", ["anvil"]));

  const run = cliJson<RunReport>(world, "run");

  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual((await provider.state()).pods, []);
  const [record] = instanceRecords(world);
  assert.ok(Date.parse(record?.deleted_at ?? "") - Date.parse(record?.running_at ?? "") >= 400);
});

test("an instance the provider will not delete is reported, stays in the ledger and fails the run", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t, { refuse_delete: true });
  writeSettings(world, enabled(provider));
  addBatch(world, rentedBatch("b1", ["anvil"]));

  const run = cliJson<RunReport>(world, "run");

  assert.equal(run.code, 1);
  assert.match(run.stderr, /could not be deleted.*thurcast rentals watchdog/s);
  assert.equal(instanceRecords(world)[0]?.deleted_at, null);
  assert.equal(cliJson<RentalStatus>(world, "rentals").report.open.length, 1);

  await provider.behave({ refuse_delete: false });
  assert.equal(cli(world, "rentals", "watchdog").code, 0);
  assert.deepEqual((await provider.state()).pods, []);
});

test("two rented stages that share a worker run back to back on one instance", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider, { ceiling: projectedCost(4) + 0.0001 }));
  const batch = rentedBatch("b1", ["anvil", "barrel"]);
  batch.stages = [present(batch.stages[0]), { ...present(batch.stages[0]), stage: "texture", needs: ["shape"] }];
  addBatch(world, batch);

  const run = cliJson<RunReport>(world, "run");

  assert.equal(run.code, 0, run.stderr + JSON.stringify(run.report.rentals));
  const state = await provider.state();
  assert.equal(creations(state).length, 1);
  assert.deepEqual(state.completed.map((job) => `${job.asset}/${job.stage}`).sort(), [
    "anvil/shape",
    "anvil/texture",
    "barrel/shape",
    "barrel/texture",
  ]);
  assert.equal(run.report.rentals[0]?.jobs, 4);

  writeSettings(world, enabled(provider, { ceiling: projectedCost(4) - 0.0001 }));
  batch.name = "b2";
  batch.assets = [
    { id: "crate", kind: "prop", params: {} },
    { id: "drum", kind: "prop", params: {} },
  ];
  addBatch(world, batch);
  assert.match(cliJson<RunReport>(world, "run", "--batch", "b2").report.rentals[0]?.reason ?? "", /projects \$/);
});

async function killedMidJob(
  world: World,
  provider: Awaited<ReturnType<typeof startProvider>>,
  signal: NodeJS.Signals = "SIGKILL",
) {
  const runner = cliStart(world, "run");
  await until(async () => (await provider.state()).posts.length === 1, "the job to reach the instance");
  runner.child.kill(signal);
  return runner.exited;
}

test("a rented stage fed by a local stage rents once, after the local stage has run for every asset", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider));
  const batch = rentedBatch("b1", ["anvil", "barrel", "crate"]);
  batch.workers["fake"] = fakeWorker(world);
  batch.stages = [stage("concept"), { ...present(batch.stages[0]), needs: ["concept"] }];
  addBatch(world, batch);

  const run = cliJson<RunReport>(world, "run");

  assert.equal(run.code, 0, run.stderr + JSON.stringify(run.report));
  const state = await provider.state();
  assert.equal(creations(state).length, 1);
  assert.equal(state.completed.length, 3);
  assert.equal(run.report.rentals[0]?.jobs, 3);
  assert.deepEqual(run.report.waiting, []);
});

test("a worker whose rented stages become ready at different times rents once and runs them all on it", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider));
  const batch = rentedBatch("b1", ["anvil", "barrel"]);
  batch.workers["fake"] = fakeWorker(world);
  batch.stages = [
    present(batch.stages[0]),
    stage("concept"),
    { ...present(batch.stages[0]), stage: "texture", needs: ["concept"] },
  ];
  addBatch(world, batch);

  const run = cliJson<RunReport>(world, "run");

  assert.equal(run.code, 0, run.stderr + JSON.stringify(run.report));
  const state = await provider.state();
  assert.equal(creations(state).length, 1);
  assert.equal(state.completed.length, 4);
  assert.equal(run.report.rentals.length, 1);
  assert.equal(run.report.rentals[0]?.jobs, 4);
  assert.deepEqual(run.report.waiting, []);
});

test("a rented stage whose inputs wait on an approval rents nothing and says what it waits for", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider));
  const batch = rentedBatch("b1", ["anvil", "barrel"]);
  batch.workers["fake"] = fakeWorker(world);
  batch.stages = [stage("concept", { gate: "owner" }), { ...present(batch.stages[0]), needs: ["concept"] }];
  addBatch(world, batch);

  const run = cliJson<RunReport>(world, "run");

  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(creations(await provider.state()), []);
  assert.equal(run.report.waiting.length, 2);
});

test("the store keeps its own id, so a moved store still finds and deletes its instance", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider));
  addBatch(world, rentedBatch("b1", ["anvil"], { sleep_ms: 5000 }));
  await killedMidJob(world, provider);
  const { id } = readJsonFile<{ id?: string }>(join(world.store, "_pipeline", "store.json"));
  assert.match(id ?? "", /^[0-9a-f]{12}$/);
  assert.equal((await provider.state()).pods[0]?.name.startsWith(`thurcast-${id}-`), true);
  const moved = { ...world, store: `${world.store}-moved` };
  renameSync(world.store, moved.store);

  const watchdog = cliJson<{ deleted: object[] }>(moved, "rentals", "watchdog");

  assert.equal(watchdog.report.deleted.length, 1);
  assert.deepEqual((await provider.state()).pods, []);
  renameSync(moved.store, world.store);
});

test("a record is not closed while the provider still lists its instance under another prefix", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider));
  addBatch(world, rentedBatch("b1", ["anvil"], { sleep_ms: 5000 }));
  await killedMidJob(world, provider);
  const marker = join(world.store, "_pipeline", "store.json");
  writeFileSync(marker, JSON.stringify({ version: 2, id: "0123456789ab" }));

  const watchdog = cliJson<{ deleted: object[] }>(world, "rentals", "watchdog");

  assert.equal(watchdog.report.deleted.length, 1);
  assert.deepEqual((await provider.state()).pods, []);
  assert.notEqual(instanceRecords(world)[0]?.deleted_at, null);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(`a runner stopped with ${signal} deletes its instance before it ends`, async (t) => {
    const world = rentalWorld();
    const provider = await startProvider(t);
    writeSettings(world, enabled(provider));
    addBatch(world, rentedBatch("b1", ["anvil"], { sleep_ms: 5000 }));

    const code = await killedMidJob(world, provider, signal);

    assert.notEqual(code, 0);
    assert.deepEqual((await provider.state()).pods, []);
    assert.equal(instanceRecords(world)[0]?.ended, "stopped");
    assert.notEqual(instanceRecords(world)[0]?.deleted_at, null);
  });
}

test("an instance that turns up after its record was closed is deleted and billed until then", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider));
  addBatch(world, rentedBatch("b1", ["anvil"]));
  cli(world, "run");
  const [closed] = instanceRecords(world);
  await provider.seedPod(closed?.name ?? "");
  await new Promise((resolve) => setTimeout(resolve, 50));

  const watchdog = cliJson<{ deleted: { reason: string }[] }>(world, "rentals", "watchdog");

  assert.equal(watchdog.report.deleted.length, 1);
  const [after] = instanceRecords(world);
  assert.ok(
    Date.parse(after?.deleted_at ?? "") > Date.parse(closed?.deleted_at ?? "") + 40,
    `${closed?.deleted_at} then ${after?.deleted_at}`,
  );
  assert.equal(after?.ended, "watchdog");
});

test("a job that would run past the ceiling is stopped and its instance deleted", async (t) => {
  const world = rentalWorld();
  const perSecond = 3600;
  const provider = await startProvider(t, {
    prices: { [RTX_4090]: { secure: perSecond, community: perSecond } },
  });
  writeSettings(world, enabled(provider, { ceiling: 1 }));
  const batch = rentedBatch("b1", ["anvil"], { sleep_ms: 8000 });
  Object.assign(batch.workers["gpu"]?.rental ?? {}, { startup_seconds: 0, seconds_per_job: 0.01 });
  addBatch(world, batch);

  const run = cliJson<RunReport>(world, "run");

  assert.equal(run.code, 1);
  assert.match(run.report.failed[0]?.error ?? "", /rentals\.ceiling .* was reached: the instance .* was deleted/);
  assert.deepEqual((await provider.state()).pods, []);
  assert.equal(instanceRecords(world)[0]?.ended, "budget");
  const { spent } = cliJson<RentalStatus>(world, "rentals").report;
  assert.ok(spent >= 1 && spent < 2.5, `spent ${spent}`);
});

test("a run of local stages only asks the provider nothing, even with rentals enabled", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider));
  const batch = rentedBatch("b1", ["anvil"]);
  batch.workers = { fake: fakeWorker(world) };
  batch.stages = [stage("concept")];
  addBatch(world, batch);

  assert.equal(cli(world, "run").code, 0);
  assert.deepEqual((await provider.state()).requests, []);
});

test("a runner stopped while its instance starts deletes it, and a second signal changes nothing", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t, { never_start: true });
  writeSettings(world, enabled(provider, { startTimeoutSeconds: 30 }));
  addBatch(world, rentedBatch("b1", ["anvil"]));
  const runner = cliStart(world, "run");
  await until(async () => (await provider.state()).pods.length === 1, "the instance to be created");

  runner.child.kill("SIGINT");
  runner.child.kill("SIGINT");

  assert.equal(await runner.exited, 1);
  assert.deepEqual((await provider.state()).pods, []);
  assert.equal(instanceRecords(world)[0]?.ended, "stopped");
});

test("a rented stage that feeds a local stage that feeds a rented stage on the same worker still runs", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider));
  const batch = rentedBatch("b1", ["anvil", "barrel", "crate"]);
  batch.workers["fake"] = fakeWorker(world);
  const [shape] = batch.stages;
  batch.stages = [
    present(shape),
    stage("uv", { needs: ["shape"] }),
    { ...present(shape), stage: "refine", needs: ["uv"] },
  ];
  addBatch(world, batch);

  const run = cliJson<RunReport>(world, "run");

  assert.equal(run.code, 0, run.stderr + JSON.stringify(run.report.waiting));
  assert.deepEqual(run.report.waiting, []);
  const state = await provider.state();
  assert.deepEqual(
    state.completed.map((job) => job.stage),
    ["shape", "shape", "shape", "refine", "refine", "refine"],
  );
  assert.equal(creations(state).length, 2);
  assert.deepEqual(state.pods, []);
  assert.equal(run.report.rentals.length, 1);
  assert.equal(run.report.rentals[0]?.jobs, 6);
  const billed = instanceRecords(world).reduce(
    (sum, record) => sum + (Date.parse(record.deleted_at ?? "") - Date.parse(record.created_at)) / 1000,
    0,
  );
  assert.ok(Math.abs((run.report.rentals[0]?.billed_seconds ?? 0) - billed) < 1e-6);
});

test("an asset whose local stage failed does not keep the other assets from the rented stage", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider));
  const batch = rentedBatch("b1", ["anvil", "barrel", "crate"]);
  batch.workers["fake"] = fakeWorker(world);
  batch.stages = [stage("concept"), { ...present(batch.stages[0]), needs: ["concept"] }];
  batch.assets[0] = { id: "anvil", kind: "prop", params: { concept: { fail: "no" } } };
  addBatch(world, batch);

  const run = cliJson<RunReport>(world, "run");

  const state = await provider.state();
  assert.equal(creations(state).length, 1);
  assert.deepEqual(state.completed.map((job) => job.asset).sort(), ["barrel", "crate"]);
  assert.equal(run.report.rentals[0]?.jobs, 2);
});

test("a runner whose job was stopped at the ceiling ends even when the worker never answers and the instance cannot be deleted", async (t) => {
  const world = rentalWorld();
  const perSecond = 3600;
  const provider = await startProvider(t, {
    prices: { [RTX_4090]: { secure: perSecond, community: perSecond } },
    refuse_delete: true,
  });
  writeSettings(world, enabled(provider, { ceiling: 1 }));
  const batch = rentedBatch("b1", ["anvil"], { sleep_ms: 30_000 });
  Object.assign(batch.workers["gpu"]?.rental ?? {}, { startup_seconds: 0, seconds_per_job: 0.01 });
  addBatch(world, batch);
  const startedAt = Date.now();

  const run = cliJson<RunReport>(world, "run");

  assert.equal(run.code, 1);
  assert.ok(Date.now() - startedAt < 10_000, `the run took ${Date.now() - startedAt} ms`);
  assert.equal(instanceRecords(world)[0]?.deleted_at, null);
});

test("the watchdog fails when rentals are enabled and it cannot ask the provider", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider));
  delete world.env["RUNPOD_API_KEY"];

  const watchdog = cli(world, "rentals", "watchdog");

  assert.equal(watchdog.code, 1);
  assert.match(watchdog.stderr, /RUNPOD_API_KEY is not set/);
});

test("the watchdog has nothing to do and succeeds while rentals are disabled and no record is open", () => {
  const world = rentalWorld();
  assert.equal(cli(world, "rentals", "watchdog").code, 0);
});

test("a record whose instance was never created costs nothing once the provider says it lists none", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider));
  addBatch(world, rentedBatch("b1", ["anvil"]));
  cli(world, "run");
  const [record] = instanceRecords(world);
  const weekAgo = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
  const never = {
    ...record,
    name: `${record?.name}-never`,
    id: null,
    created_at: weekAgo,
    running_at: null,
    deleted_at: null,
    jobs: 0,
  };
  delete never.ended;
  writeFileSync(join(world.store, "_pipeline", "rentals", "instances", `${never.name}.json`), JSON.stringify(never));
  const before = cliJson<RentalStatus>(world, "rentals").report.spent;
  assert.ok(before > 100, `an open record counts until now: ${before}`);

  assert.equal(cli(world, "rentals", "watchdog").code, 0);

  assert.ok(cliJson<RentalStatus>(world, "rentals").report.spent < 0.01);
});

const PER_SECOND = 3600;

test("an idle instance is deleted when the ceiling is reached, also while a local job runs", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t, {
    prices: { [RTX_4090]: { secure: PER_SECOND, community: PER_SECOND } },
  });
  writeSettings(world, enabled(provider, { ceiling: 2, idleWindowSeconds: 60 }));
  const batch = rentedBatch("b1", ["anvil"]);
  Object.assign(batch.workers["gpu"]?.rental ?? {}, { startup_seconds: 0, seconds_per_job: 0.01 });
  batch.workers["fake"] = fakeWorker(world);
  batch.stages = [present(batch.stages[0]), stage("uv", { needs: ["shape"], params: { sleep_ms: 5000 } })];
  addBatch(world, batch);

  const run = cliJson<RunReport>(world, "run");

  assert.equal(run.code, 1);
  assert.equal(instanceRecords(world)[0]?.ended, "budget");
  assert.deepEqual((await provider.state()).pods, []);
  const { spent } = cliJson<RentalStatus>(world, "rentals").report;
  assert.ok(spent >= 2 && spent < 3.5, `spent ${spent}`);
  assert.equal(readManifestJson(world, "anvil").rounds["r1"]?.stages["uv"]?.state, "checked");
});

for (const { who, ...behaviour } of [
  { who: "the runner", read_delay_ms: 0 },
  { who: "the provider", read_delay_ms: 1500 },
  { who: "the provider, whose clock is ahead,", stop_early_ms: 500 },
  { who: "the provider, which bills less than its listed price,", billed_share: 0.01 },
])
  test(`an instance still starting at the ceiling is deleted for the ceiling, when ${who} sees it first`, async (t) => {
    const world = rentalWorld();
    const provider = await startProvider(t, {
      never_start: true,
      ...behaviour,
      prices: { [RTX_4090]: { secure: PER_SECOND, community: PER_SECOND } },
    });
    writeSettings(world, enabled(provider, { ceiling: 1, startTimeoutSeconds: 60 }));
    const batch = rentedBatch("b1", ["anvil"]);
    Object.assign(batch.workers["gpu"]?.rental ?? {}, { startup_seconds: 0, seconds_per_job: 0.01 });
    addBatch(world, batch);

    const run = cliJson<RunReport>(world, "run");

    assert.equal(run.code, 1);
    assert.match(
      run.report.rentals[0]?.reason ?? "",
      /rentals\.ceiling .* was reached while the instance .* was starting/,
    );
    assert.equal(instanceRecords(world)[0]?.ended, "budget");
    assert.deepEqual((await provider.state()).pods, []);
    assert.ok(cliJson<RentalStatus>(world, "rentals").report.spent < 2.5);
  });

test("a starting instance that reaches its maximum age is recorded so when the provider stops it a moment early", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t, { never_start: true, stop_early_ms: 500 });
  writeSettings(world, enabled(provider, { maxInstanceSeconds: 2, startTimeoutSeconds: 60 }));
  addBatch(world, rentedBatch("b1", ["anvil"]));

  const run = cliJson<RunReport>(world, "run");

  assert.match(run.report.rentals[0]?.reason ?? "", /reached its maximum age of 2 s/);
  assert.equal(instanceRecords(world)[0]?.ended, "max-age");
});

test("a runner stopped while it deletes its instance waits for the deletion", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t, { delete_delay_ms: 1500 });
  writeSettings(world, enabled(provider));
  addBatch(world, rentedBatch("b1", ["anvil"]));
  const runner = cliStart(world, "run");
  await until(
    async () => (await provider.state()).requests.some((request) => request.method === "DELETE"),
    "the deletion to be asked for",
  );

  runner.child.kill("SIGINT");
  await runner.exited;

  assert.deepEqual((await provider.state()).pods, []);
  assert.notEqual(instanceRecords(world)[0]?.deleted_at, null);
});

test("a lost job is rented for again while another asset's next rented stage waits on an approval", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t, { interrupt_on_post: 2 });
  writeSettings(world, enabled(provider));
  const batch = rentedBatch("b1", ["anvil", "barrel"], { sleep_ms: LONG_ENOUGH_TO_SEND_A_PIECE_BACK_MS });
  batch.stages = [
    { ...present(batch.stages[0]), gate: "owner" },
    { ...present(batch.stages[0]), stage: "refine", needs: ["shape"] },
  ];
  addBatch(world, batch);
  assert.deepEqual(
    cliJson<RunReport>(world, "run").report.failed.map((job) => job.asset),
    ["barrel"],
  );
  await provider.behave({ interrupt_on_post: 0 });

  const second = cliJson<RunReport>(world, "run");

  assert.equal(second.report.ran, 1, JSON.stringify(second.report.waiting));
  assert.equal(creations(await provider.state()).length, 2);
  assert.equal(stateOf(world, "barrel"), "checked");
});

test("two rented workers whose stages feed each other both run", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider));
  const batch = rentedBatch("b1", ["anvil", "barrel"]);
  const [first] = batch.stages;
  batch.workers["gpu2"] = { ...present(batch.workers.gpu), tool: { name: "fake-gpu-2", version: "1.0.0" } };
  batch.stages = [
    { ...present(first), stage: "s1" },
    { ...present(first), stage: "s3", worker: "gpu2" },
    { ...present(first), stage: "s2", worker: "gpu2", needs: ["s1"] },
    { ...present(first), stage: "s4", needs: ["s3"] },
  ];
  addBatch(world, batch);

  const run = cliJson<RunReport>(world, "run");

  assert.equal(run.code, 0, run.stderr + JSON.stringify(run.report.waiting));
  assert.equal((await provider.state()).completed.length, 8);
  assert.deepEqual((await provider.state()).pods, []);
});
