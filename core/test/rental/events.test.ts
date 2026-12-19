import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseRunnerEvent } from "../../src/documents.ts";
import { runQueue } from "../../src/runner/runner.ts";
import { addBatch, capture, idleGpu } from "../runner/support.ts";
import {
  enabled,
  PRICE_PER_HOUR,
  rentalWorld,
  rentedBatch,
  RTX_4090,
  startProvider,
  writeSettings,
} from "./support.ts";

const CEILING = 20;

test("a rented run publishes each state of its instance with its price, its cost and the total against the ceiling", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider, { ceiling: CEILING }));
  addBatch(world, rentedBatch("b1", ["anvil", "barrel"]));
  const { events, publish } = capture();

  const report = await runQueue({
    store: world.store,
    publish,
    gpu: idleGpu,
    gpuLock: world.env.ASSETSMITH_GPU_LOCK ?? "",
    commit: "testcommit",
    env: world.env,
  });

  assert.equal(report.ok, true, JSON.stringify(report));
  const rental = events.filter((event) => event.type.startsWith("assetsmith.rental."));
  for (const event of rental) parseRunnerEvent(event, event.type);
  assert.deepEqual(
    rental.map((event) => event.type),
    [
      "assetsmith.rental.requested",
      "assetsmith.rental.starting",
      "assetsmith.rental.running",
      "assetsmith.rental.running",
      "assetsmith.rental.running",
      "assetsmith.rental.deleted",
    ],
  );
  const podId = rental[1]?.data.pod_id;
  assert.equal(typeof podId, "string");
  for (const event of rental) {
    assert.equal(event.correlation, "b1");
    assert.equal(event.subject, rental[0]?.subject);
    assert.equal(event.data.batch, "b1");
    assert.equal(event.data.worker, "gpu");
    assert.equal(event.data.gpu_type, RTX_4090);
    assert.equal(event.data.price_per_hour, PRICE_PER_HOUR);
    assert.equal(event.data.ceiling, CEILING);
    assert.equal(typeof event.data.cost, "number");
    assert.equal(typeof event.data.spent, "number");
    assert.ok((event.data.spent as number) >= (event.data.cost as number));
  }
  assert.deepEqual(
    rental.map((event) => event.data.state),
    ["requested", "starting", "running", "running", "running", "deleted"],
  );
  assert.deepEqual(
    rental.slice(1).map((event) => event.data.pod_id),
    rental.slice(1).map(() => podId),
  );
  assert.deepEqual(
    rental.map((event) => event.data.jobs),
    [0, 0, 0, 1, 2, 2],
  );
  assert.equal(rental.at(-1)?.data.ended, "drained");
  assert.equal(new Set(events.map((event) => event.key)).size, events.length);
});

test("a refused rental publishes why, with the total against the ceiling", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider, { ceiling: 0.01 }));
  addBatch(world, rentedBatch("b1", ["anvil"]));
  const { events, publish } = capture();

  await runQueue({
    store: world.store,
    publish,
    gpu: idleGpu,
    gpuLock: world.env.ASSETSMITH_GPU_LOCK ?? "",
    commit: "testcommit",
    env: world.env,
  });

  const refused = events.filter((event) => event.type === "assetsmith.rental.refused");
  assert.equal(refused.length, 1);
  assert.equal(refused[0]?.subject, "b1/gpu");
  assert.equal(refused[0]?.data.state, "refused");
  assert.equal(refused[0]?.data.gpu_type, RTX_4090);
  assert.equal(refused[0]?.data.ceiling, 0.01);
  assert.equal(refused[0]?.data.spent, 0);
  assert.match(String(refused[0]?.data.reason), /no instance was created/);
});

test("a rental event that cannot be published is reported and the instance is still deleted", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider));
  addBatch(world, rentedBatch("b1", ["anvil"]));
  const warnings: string[] = [];

  const report = await runQueue({
    store: world.store,
    publish: async (event) => {
      if (event.type.startsWith("assetsmith.rental.")) throw new Error("fleet timed out");
    },
    gpu: idleGpu,
    gpuLock: world.env.ASSETSMITH_GPU_LOCK ?? "",
    commit: "testcommit",
    env: world.env,
    warn: (message) => warnings.push(message),
  });

  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.ran, 1);
  assert.deepEqual((await provider.state()).pods, []);
  assert.ok(warnings.some((warning) => /events are not published: fleet timed out/.test(warning)));
});

test("closing the rentals waits until their last event is published", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider));
  addBatch(world, rentedBatch("b1", ["anvil"]));
  const published: string[] = [];
  let closed: Promise<void> | undefined;
  let publishedWhenClosed: string[] = [];

  await runQueue({
    store: world.store,
    publish: async (event) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      published.push(event.type);
    },
    gpu: idleGpu,
    gpuLock: world.env.ASSETSMITH_GPU_LOCK ?? "",
    commit: "testcommit",
    env: world.env,
    onRentals: (rentals) => {
      const closeAll = rentals.closeAll.bind(rentals);
      rentals.closeAll = (ended) =>
        (closed ??= closeAll(ended).then(() => {
          publishedWhenClosed = [...published];
        }));
    },
  });

  await closed;
  assert.equal(publishedWhenClosed.filter((type) => type === "assetsmith.rental.deleted").length, 1);
});

test("a rented run writes its rental events to the journal under the names the previous release reads", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider, { ceiling: CEILING }));
  addBatch(world, rentedBatch("b1", ["anvil"]));
  const { publish } = capture();
  await runQueue({
    store: world.store,
    publish,
    gpu: idleGpu,
    gpuLock: world.env.ASSETSMITH_GPU_LOCK ?? "",
    commit: "testcommit",
    env: world.env,
  });
  const types = readFileSync(`${world.store}/_pipeline/events.jsonl`, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line).type as string)
    .filter((type) => type.includes(".rental."));
  assert.ok(types.length > 0);
  assert.deepEqual(
    types.filter((type) => !type.startsWith("assetgen.rental.")),
    [],
  );
});
