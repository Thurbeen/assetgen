import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { readLogTail } from "../../src/runner/journal.ts";
import type { RunReport } from "../../src/runner/runner.ts";
import { type StepProgress, stepsReport } from "../../src/steps.ts";
import { addBatch, cliJson, cliStart, type World } from "../runner/support.ts";
import {
  creations,
  enabled,
  instanceRecords,
  rentalWorld,
  rentedBatch,
  rentedWorker,
  startProvider,
  writeSettings,
} from "./support.ts";

type Behaviour = Parameters<typeof startProvider>[1];

const SMALL = 1000;
const SMALLER_THAN_THE_SOCKET_BUFFERS = 3_000_000;
const LARGER_THAN_THE_SOCKET_BUFFERS = 48_000_000;
const STALLED_RUN_MS = 60_000;

function pinnedPicture(world: World, asset: string, bytes: number) {
  const picture = Buffer.alloc(bytes, asset);
  mkdirSync(join(world.store, asset), { recursive: true });
  writeFileSync(join(world.store, asset, "drawn.png"), picture);
  return { file: "drawn.png", sha256: createHash("sha256").update(picture).digest("hex") };
}

async function rentedPictures(
  t: TestContext,
  behaviour: Behaviour,
  {
    limitMs = 300,
    bytes = SMALL,
    params = {},
    rental = {},
    assets = ["anvil", "barrel"],
  }: { limitMs?: number; bytes?: number; params?: object; rental?: object; assets?: string[] } = {},
) {
  const world = rentalWorld();
  world.env["THURCAST_REQUEST_TIMEOUT_MS"] = String(limitMs);
  const provider = await startProvider(t, behaviour);
  writeSettings(world, enabled(provider));
  const batch = rentedBatch("b1", assets, { ...params }, { workers: { gpu: rentedWorker(rental) } });
  for (const asset of batch.assets) asset.inputs = { shape: { "picture.png": pinnedPicture(world, asset.id, bytes) } };
  addBatch(world, batch);
  return { world, provider };
}

const run = (world: World) => cliJson<RunReport>(world, "run");

const runPatiently = (world: World) => run({ ...world, env: { ...world.env, THURCAST_REQUEST_TIMEOUT_MS: "30000" } });

async function theNextRunUsesAnotherMachine(world: World, provider: Awaited<ReturnType<typeof startProvider>>) {
  assert.equal(runPatiently(world).code, 0);
  const state = await provider.state();
  assert.equal(state.completed.length, 2);
  assert.equal(creations(state).length, 2);
  assert.deepEqual(state.pods, []);
}

test("a machine that never answers a transfer is deleted, and the next run starts on another", async (t) => {
  const { world, provider } = await rentedPictures(t, { mute_worker: true });

  const { code, report } = run(world);

  assert.equal(code, 1);
  assert.match(report.failed[0]?.error ?? "", /sending picture\.png to the machine stopped 3 times.*no answer/);
  assert.equal(report.failed.length, 1);
  assert.deepEqual((await provider.state()).pods, []);
  assert.equal(instanceRecords(world)[0]?.ended, "interrupted");

  await provider.behave({ mute_worker: false });
  await theNextRunUsesAnotherMachine(world, provider);
});

test("a machine that stops reading in the middle of a large file is deleted, though it answers other requests", async (t) => {
  const { world, provider } = await rentedPictures(
    t,
    { silent_inputs: 100 },
    { limitMs: 1000, bytes: LARGER_THAN_THE_SOCKET_BUFFERS },
  );

  const started = Date.now();
  const { code, report } = run(world);

  assert.equal(code, 1);
  assert.ok(Date.now() - started < STALLED_RUN_MS, `the run took ${Date.now() - started} ms`);
  assert.match(report.failed[0]?.error ?? "", /sending picture\.png to the machine stopped 3 times/);
  const state = await provider.state();
  assert.equal(state.inputs.length, 3);
  assert.deepEqual(state.pods, []);

  await provider.behave({ silent_inputs: 0 });
  await theNextRunUsesAnotherMachine(world, provider);
});

test("a machine that stalled is deleted, also when its last try ends in a broken connection", async (t) => {
  const { world, provider } = await rentedPictures(t, { silent_inputs: 2, reset_inputs: 1 });

  const { code, report } = run(world);

  assert.equal(code, 1);
  assert.equal(report.failed.length, 1);
  assert.deepEqual((await provider.state()).pods, []);
  assert.equal(instanceRecords(world)[0]?.ended, "interrupted");
});

test("a machine whose connections only broke is kept for the next job when it still answers", async (t) => {
  const { world, provider } = await rentedPictures(t, { reset_inputs: 3 });

  const { code, report } = runPatiently(world);

  assert.equal(code, 1);
  assert.equal(report.failed.length, 1);
  const state = await provider.state();
  assert.equal(state.completed.length, 1);
  assert.equal(creations(state).length, 1);
});

test("a machine that stops in the middle of every output is deleted, though it answers other requests", async (t) => {
  const { world, provider } = await rentedPictures(t, { silent_outputs: 100 });

  const { code, report } = run(world);

  assert.equal(code, 1);
  assert.match(report.failed[0]?.error ?? "", /bringing made\.txt back from the machine stopped 3 times/);
  const state = await provider.state();
  assert.equal(state.completed.length, new Set(state.posts.map(({ job_key }) => job_key)).size);
  assert.deepEqual(state.pods, []);

  await provider.behave({ silent_outputs: 0 });
  assert.equal(runPatiently(world).code, 0);
  assert.equal(creations(await provider.state()).length, 2);
});

test("a large input that moves slowly for longer than the limit is not cut off", async (t) => {
  const { world, provider } = await rentedPictures(
    t,
    { input_bytes_per_ms: 12_000 },
    { limitMs: 2000, bytes: LARGER_THAN_THE_SOCKET_BUFFERS },
  );
  const { code, stderr } = run(world);
  assert.equal(code, 0, stderr);
  assert.equal((await provider.state()).inputs.length, 2);
  assert.equal(instanceRecords(world)[0]?.transfers?.retries, 0);
});

test("an output that moves slowly for longer than the limit is not cut off", async (t) => {
  const { world } = await rentedPictures(t, { output_ms_per_byte: 40 }, { limitMs: 600 });
  const { code, stderr } = run(world);
  assert.equal(code, 0, stderr);
  assert.equal(instanceRecords(world)[0]?.transfers?.retries, 0);
});

const progressOf = (world: World): StepProgress | undefined =>
  stepsReport(world.store)
    .assets.flatMap(({ runs }) => runs.flatMap(({ steps }) => steps))
    .find(({ state }) => state === "running")?.progress;

async function progressThat(world: World, matches: (progress: StepProgress) => boolean): Promise<StepProgress> {
  const seen = new Set<string>();
  for (const giveUpAt = Date.now() + 15_000; Date.now() < giveUpAt; await sleep(20)) {
    const progress = progressOf(world);
    if (progress && matches(progress)) return progress;
    seen.add(JSON.stringify(progress));
  }
  throw new Error(`never shown; seen: ${[...seen].join(" ")}`);
}

test("while the machine gives no answer the running step says since when, and it stops saying so after", async (t) => {
  const { world } = await rentedPictures(t, { silent_inputs: 1 }, { limitMs: 3000, params: { sleep_ms: 2000 } });
  const before = Date.now();
  const running = cliStart(world, "run");

  const silent = await progressThat(world, ({ silent_since }) => silent_since !== undefined);
  assert.equal(silent.message, "no answer from the machine");
  const since = Date.parse(silent.silent_since ?? "");
  assert.ok(since >= before && since <= Date.now(), silent.silent_since);

  const working = await progressThat(world, ({ message }) => /works on the job/.test(message ?? ""));
  assert.equal(working.silent_since, undefined);
  assert.ok((instanceRecords(world)[0]?.transfers?.files ?? 0) >= 1);
  assert.equal(await running.exited, 0);
});

test("an upload that still moves is not shown as a machine without an answer", async (t) => {
  const { world } = await rentedPictures(
    t,
    { input_bytes_per_ms: 1000 },
    { limitMs: 3000, bytes: SMALLER_THAN_THE_SOCKET_BUFFERS },
  );
  const running = cliStart(world, "run");
  const shown = new Set<string | undefined>();
  let isOver = false;
  void running.exited.then(() => (isOver = true));

  for (; !isOver; await sleep(20)) shown.add(progressOf(world)?.message);

  assert.equal(await running.exited, 0);
  assert.ok(shown.has("sending picture.png to the machine"), [...shown].join());
  assert.ok(!shown.has("no answer from the machine"));
});

test("after the upload the step says what the machine does and since when, with its files counted", async (t) => {
  const { world, provider } = await rentedPictures(
    t,
    { running: { phase: "load" }, never_finish: true },
    { limitMs: 60_000 },
  );
  const running = cliStart(world, "run");

  const preparing = await progressThat(world, ({ message }) => message === "preparing the model on the machine");
  assert.ok(Date.parse(preparing.since ?? "") <= Date.now(), preparing.since);
  assert.ok((instanceRecords(world)[0]?.transfers?.files ?? 0) >= 1);

  await provider.behave({ running: { phase: "compute" } });
  const drawing = await progressThat(world, ({ message }) => message === "drawing on the machine");
  assert.ok(Date.parse(drawing.since ?? "") > Date.parse(preparing.since ?? ""));

  await provider.behave({ never_finish: false });
  assert.equal(await running.exited, 0);
});

test("a job that fails before its machine works on it does not show the log of an earlier try", async (t) => {
  const { world, provider } = await rentedPictures(
    t,
    { running: { phase: "compute", quiet_seconds: 0, log: "the first try" }, never_finish: true },
    { limitMs: 3000, rental: { max_job_seconds: 0.5 }, assets: ["anvil"] },
  );
  assert.match(run(world).report.failed[0]?.error ?? "", /did not end within 0\.5 s/);
  const [log = ""] = readdirSync(join(world.store, "_pipeline", "logs"));
  const jobKey = log.replace(/\.log$/, "");
  assert.equal(readLogTail(world.store, jobKey), "the first try");

  await provider.behave({ mute_worker: true });
  const { report } = run({ ...world, env: { ...world.env, THURCAST_REQUEST_TIMEOUT_MS: "300" } });

  assert.match(report.failed[0]?.error ?? "", /sending picture\.png to the machine stopped/);
  assert.equal(readLogTail(world.store, jobKey), undefined);
});

test("a machine that reports an impossible time without a sign of life does not break the job", async (t) => {
  const { world } = await rentedPictures(
    t,
    { running: { phase: "compute", quiet_seconds: 1e300 } },
    { limitMs: 30_000, params: { sleep_ms: 1000 } },
  );
  const { code, stderr } = run(world);
  assert.equal(code, 0, stderr);
});
