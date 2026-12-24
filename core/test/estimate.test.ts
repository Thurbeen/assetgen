import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { estimate, forecastBatch, historyKey, queueStarts, readHistory, startRefusal } from "../src/estimate.ts";
import { readQueue, writeEntry } from "../src/runner/queue.ts";
import type { Batch } from "../src/runner/schema.ts";
import { stepsReport } from "../src/steps.ts";
import { rentedWorker } from "./rental/support.ts";
import { addBatch, batch, makeWorld, stage, type World } from "./runner/support.ts";

const START = Date.parse("2026-01-05T10:00:00Z");

function ranFor(world: World, batchName: string, jobKey: string, stageName: string, seconds: number, at: number) {
  const event = (type: string, when: number) =>
    `${JSON.stringify({
      at: new Date(when).toISOString(),
      type: `thurcast.stage.${type}`,
      subject: `anvil/${stageName}`,
      key: `${jobKey}-${type}`,
      correlation: batchName,
      data: { batch: batchName, asset: "anvil", stage: stageName, job_key: jobKey, state: type },
    })}\n`;
  appendFileSync(
    join(world.store, "_pipeline", "events.jsonl"),
    event("running", at) + event("produced", at + seconds * 1000),
  );
}

function rented(world: World, name: string, seconds: number, jobs: number, startupSeconds = 0) {
  const dir = join(world.store, "_pipeline", "rentals", "instances");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${name}.json`),
    JSON.stringify({
      version: 2,
      name,
      provider: "runpod",
      id: `pod-${name}`,
      batch: "b1",
      round: "r1",
      worker: "fake",
      stages: ["shape"],
      gpu_type: "NVIDIA A40",
      gpu_count: 1,
      price_per_hour: 3.6,
      projected_seconds: 60,
      created_at: new Date(START).toISOString(),
      running_at: new Date(START + startupSeconds * 1000).toISOString(),
      deleted_at: new Date(START + (startupSeconds + seconds) * 1000).toISOString(),
      jobs,
      sampled: { model_load: 0, compute: 0, waiting: 0 },
    }),
  );
}

test("an estimate is the median of the recent runs of the same stage and worker, and says when there is none", () => {
  const world = makeWorld();
  assert.equal(addBatch(world, batch(world, "b1", ["anvil"], [stage("shape"), stage("paint")])).code, 0);
  ranFor(world, "b1", "j1", "shape", 60, START);
  ranFor(world, "b1", "j2", "shape", 300, START + 600_000);
  ranFor(world, "b1", "j3", "shape", 120, START + 1_200_000);
  rented(world, "pod-a", 100, 1);
  rented(world, "pod-b", 300, 1);
  rented(world, "pod-c", 1000, 2);

  const history = readHistory(world.store);
  const local = estimate(history, [{ stage: "shape", worker: "fake", placement: "local" }], 2);
  assert.deepEqual(local?.stages[0], {
    stage: "shape",
    worker: "fake",
    runsOn: "local",
    history: 3,
    seconds: 240,
    cost: 0,
  });
  assert.equal(local?.seconds, 240, "two assets run the stage twice: twice the median of 120 s");
  assert.equal(local?.cost, 0, "a local run costs nothing");

  const onRental = estimate(history, [{ stage: "shape", worker: "fake", placement: "rented" }], 1);
  assert.equal(onRental?.stages[0]?.runsOn, "rented");
  assert.equal(onRental?.cost, 0.3, "the median rented cost per job: 0.1, 0.3 and 0.5 USD");

  const fresh = estimate(history, [{ stage: "rig", worker: "fake", placement: "rented" }], 1);
  assert.deepEqual(fresh?.stages[0], {
    stage: "rig",
    worker: "fake",
    runsOn: "rented",
    history: 0,
    seconds: null,
    cost: null,
  });
  assert.equal(fresh?.seconds, null, "no history yet: no number is made up");
  assert.equal(fresh?.cost, null);

  const otherWorker = estimate(history, [{ stage: "shape", worker: "another", placement: "local" }], 1);
  assert.equal(otherWorker?.stages[0]?.seconds, null, "another worker's runs say nothing about this one");
});

test("a rented run pays the start-up once and each job's share of the rest", () => {
  const world = makeWorld();
  assert.equal(addBatch(world, batch(world, "b1", ["anvil"], [stage("shape")])).code, 0);
  rented(world, "pod-a", 200, 2, 100);
  const history = readHistory(world.store);
  const run = (assets: number) =>
    estimate(history, [{ stage: "shape", worker: "fake", placement: "rented" }], assets)?.cost;
  assert.equal(run(1)?.toFixed(2), "0.20", "0.10 start-up and one 0.10 job");
  assert.equal(run(3)?.toFixed(2), "0.40");
  assert.equal(estimate(history, [], 1), null, "no stage to run gives no estimate, not a zero");
  assert.equal(
    estimate(history, [{ stage: "shape", placement: "rented" }], 1)?.cost,
    null,
    "an unknown worker has no history",
  );
});

test("a start is forecast as refused over the agent cap or without a cost history, and never for a local run", () => {
  const known = estimate(
    {
      durations: new Map([[historyKey("shape", "fake"), [60]]]),
      rentals: new Map([[historyKey("shape", "fake"), { startup: [0], perJob: [0.5] }]]),
    },
    [{ stage: "shape", worker: "fake", placement: "rented" }],
    1,
  );
  const capOf = (cap: number, left = 0) => ({ cap, left });
  assert.match(
    startRefusal(known, capOf(0)) ?? "",
    /estimate of \$0\.50 is over the agent cap of \$0\.00, and no budget is granted/,
  );
  assert.match(startRefusal(known, capOf(1), 1.5) ?? "", /estimate of \$1\.50 is over the agent cap of \$1\.00/);
  assert.equal(startRefusal(known, capOf(1)), undefined);
  assert.equal(startRefusal(known, capOf(0, 2)), undefined, "a budget that holds the estimate starts it");
  assert.match(startRefusal(known, capOf(0, 0.2)) ?? "", /only \$0\.20 is left of the budget granted/);
  assert.ok(known);
  const tiny = { ...known, cost: 0.0004 };
  assert.match(startRefusal(tiny, capOf(0)) ?? "", /estimate of \$0\.0004 is over the agent cap of \$0\.0000/);
  const unknown = estimate(
    { durations: new Map(), rentals: new Map() },
    [{ stage: "rig", worker: "w", placement: "rented" }],
    1,
  );
  assert.match(startRefusal(unknown, capOf(5)) ?? "", /no cost history/);
  const local = estimate(
    { durations: new Map(), rentals: new Map() },
    [{ stage: "rig", worker: "w", placement: "local" }],
    1,
  );
  assert.equal(startRefusal(local, capOf(0)), undefined);
});

test("a failed run says what it cost: 0 when nothing was rented, the rented time when something was", () => {
  const world = makeWorld();
  assert.equal(addBatch(world, batch(world, "b1", ["anvil"], [stage("shape")])).code, 0);
  assert.equal(addBatch(world, batch(world, "b2", ["anvil"], [stage("shape")], { round: "r2" })).code, 0);
  for (const entry of readQueue(world.store)) writeEntry(world.store, { ...entry, state: "failed" });
  rented(world, "pod-a", 100, 1);

  const runs = stepsReport(world.store).assets.flatMap((asset) => asset.runs);
  assert.deepEqual(
    runs.map((run) => [run.batch, run.state, run.batch_cost]),
    [
      ["b1", "failed", 0.1],
      ["b2", "failed", 0],
    ],
  );
});

test("queue add by an agent queues a rented batch over the cap with its estimate and a warning, and a local one with neither", () => {
  const world = makeWorld();
  const agent = { ...world, env: { ...world.env, FLEET_TASK: "crate-builder" } };
  const added = addBatch(
    agent,
    batch(world, "b1", ["crate"], [stage("shape", { placement: "rented" })], { workers: { fake: rentedWorker() } }),
  );
  assert.equal(added.code, 0, added.stderr);
  assert.match(added.stdout, /estimate: rented, no history yet/);
  assert.match(
    added.stdout,
    /warning: this would be refused at the start: .*no cost history.*agent cap of \$0\.00, and no budget is granted; a person can start it on the page/,
  );
  const local = addBatch(agent, batch(world, "b2", ["crate"], [stage("shape")]));
  assert.equal(local.code, 0, "a local run is never capped");
  assert.doesNotMatch(local.stdout, /estimate|warning/);
  assert.deepEqual(
    readQueue(world.store).map((entry) => entry.batch.name),
    ["b1", "b2"],
  );
});

test("a queued step starts after the running job and every job ahead, each from its history", () => {
  const history = {
    durations: new Map([
      [historyKey("concept", "fake"), [100, 120, 110]],
      [historyKey("views", "fake"), [60]],
    ]),
    rentals: new Map(),
  };
  const now = Date.parse("2026-01-01T00:01:00Z");
  const running = { stage: "concept", worker: "fake", state: "running", started_at: "2026-01-01T00:00:00Z" };
  const queued = (stage: string, ahead: number) => ({ stage, worker: "fake", state: "queued", ahead });
  const starts = queueStarts(
    history,
    [running, queued("views", 0), queued("concept", 1), queued("bake", 2), queued("views", 3)],
    now,
  );
  assert.deepEqual(
    [...starts],
    [
      [0, 50],
      [1, 110],
      [2, 220],
    ],
  );
  assert.deepEqual([...queueStarts(history, [{ ...running, stage: "bake" }, queued("views", 0)], now)], []);
});

test("no start time is given when nothing runs, the running job is past its history, or rented or grouped work is in the way", () => {
  const history = { durations: new Map([[historyKey("concept", "fake"), [100]]]), rentals: new Map() };
  const now = Date.parse("2026-01-01T00:01:00Z");
  const running = { stage: "concept", worker: "fake", state: "running", started_at: "2026-01-01T00:00:00Z" };
  const queued = (ahead: number, more: object = {}) => ({
    stage: "concept",
    worker: "fake",
    state: "queued",
    ahead,
    ...more,
  });
  assert.deepEqual([...queueStarts(history, [queued(0)], now)], []);
  assert.deepEqual([...queueStarts(history, [{ ...running, started_at: "2025-12-31T23:00:00Z" }, queued(0)], now)], []);
  assert.deepEqual([...queueStarts(history, [{ ...running, placement: "rented" }, queued(0)], now)], []);
  assert.deepEqual([...queueStarts(history, [running, queued(0, { placement: "rented" }), queued(1)], now)], [[0, 40]]);
  assert.deepEqual([...queueStarts(history, [running, queued(0, { slots: 3 }), queued(1)], now)], [[0, 40]]);
});

test("a batch with several GPU types is held against the dearest one, however it is queued or resumed", () => {
  const world = makeWorld();
  assert.equal(addBatch(world, batch(world, "b1", ["anvil"], [stage("shape")])).code, 0);
  rented(world, "pod-a", 200, 2, 100);
  writeFileSync(
    join(world.store, "_pipeline", "settings.json"),
    JSON.stringify({ version: 2, rentals: { agentCap: 1 } }),
  );
  const shape = { ...stage("shape"), worker: "fake", placement: "rented" as const };
  const plain = rentedWorker({ startup_seconds: 600, seconds_per_job: 3000, price_per_hour: 0.5 });
  const several = rentedWorker({
    startup_seconds: 600,
    seconds_per_job: 3000,
    price_per_hour: 0.5,
    fallback_gpus: [{ gpu_type: "NVIDIA Dear 80", price_per_hour: 2 }],
  });
  const queued = (fake: typeof plain) => ({ ...batch(world, "b2", ["anvil"], [shape]), workers: { fake } }) as Batch;
  assert.equal(forecastBatch(world.store, queued(plain), "task-a").warning, undefined);
  assert.match(forecastBatch(world.store, queued(several), "task-a").warning ?? "", /estimate of \$2\.00 is over/);
  assert.equal(forecastBatch(world.store, queued(several), undefined).warning, undefined);
});
