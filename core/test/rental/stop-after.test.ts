import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runQueue } from "../../src/runner/runner.ts";
import { addBatch, capture, fakeWorker, idleGpu, stage } from "../runner/support.ts";
import { enabled, projectedCost, rentalWorld, rentedBatch, startProvider, writeSettings } from "./support.ts";

const RUN_DEADLINE_MS = 20_000;

test("a rented pod drains and is deleted once its batch stops after shape, though later stages share its worker", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider, { ceiling: 20 }));
  const stages = [
    stage("shape", { worker: "gpu", placement: "rented" }),
    stage("retopo", { worker: "gpu", placement: "rented", needs: ["shape"] }),
  ];
  assert.equal(addBatch(world, rentedBatch("b1", ["anvil"], {}, { stages, stop_after: "shape" })).code, 0);
  const { events, publish } = capture();

  const run = runQueue({
    store: world.store,
    publish,
    gpu: idleGpu,
    gpuLock: world.env.ASSETSMITH_GPU_LOCK ?? "",
    commit: "testcommit",
    env: world.env,
  });
  let deadline: NodeJS.Timeout | undefined;
  const stuck = new Promise<never>((_, reject) => {
    deadline = setTimeout(() => reject(new Error("the runner kept the pod for a held stage")), RUN_DEADLINE_MS);
  });
  try {
    await Promise.race([run, stuck]);
  } finally {
    clearTimeout(deadline);
  }

  const produced = events.filter((event) => event.type === "assetsmith.stage.checked").map((event) => event.subject);
  assert.deepEqual(produced, ["anvil/shape"]);
  const deleted = events.filter((event) => event.type === "assetsmith.rental.deleted");
  assert.equal(deleted.length, 1);
  assert.equal(deleted[0]?.data.ended, "drained");
  const entry = JSON.parse(readFileSync(join(world.store, "_pipeline", "queue", "b1.json"), "utf8")) as {
    state: string;
    stop?: { reason: string };
  };
  assert.deepEqual([entry.state, entry.stop?.reason], ["stopped", "stopped after shape"]);
});

async function runWithin(world: ReturnType<typeof rentalWorld>) {
  const { events, publish } = capture();
  const run = runQueue({
    store: world.store,
    publish,
    gpu: idleGpu,
    gpuLock: world.env.ASSETSMITH_GPU_LOCK ?? "",
    commit: "testcommit",
    env: world.env,
  });
  let deadline: NodeJS.Timeout | undefined;
  const stuck = new Promise<never>((_, reject) => {
    deadline = setTimeout(() => reject(new Error("the run did not end")), RUN_DEADLINE_MS);
  });
  try {
    return { report: await Promise.race([run, stuck]), events };
  } finally {
    clearTimeout(deadline);
  }
}

const queueEntryOf = (world: ReturnType<typeof rentalWorld>, name: string) =>
  JSON.parse(readFileSync(join(world.store, "_pipeline", "queue", `${name}.json`), "utf8")) as { state: string };

test("a stage held after shape does not defer the rented shape that shares its pod", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider, { ceiling: 20 }));
  const stages = [
    stage("concept"),
    stage("shape", { worker: "gpu", placement: "rented", needs: ["concept"] }),
    stage("uv", { needs: ["concept"] }),
    stage("texture", { worker: "gpu", placement: "rented", needs: ["uv"] }),
  ];
  const held = rentedBatch("b2", ["anvil"], {}, { stages, stop_after: "shape" });
  held.workers.fake = fakeWorker(world);
  assert.equal(addBatch(world, held).code, 0);

  const { events } = await runWithin(world);
  const checked = events.filter((event) => event.type === "assetsmith.stage.checked").map((event) => event.subject);
  assert.deepEqual(checked, ["anvil/concept", "anvil/shape"]);
  assert.equal(queueEntryOf(world, "b2").state, "stopped");
});

test("a rental for a batch held after shape is sized for shape alone, so the ceiling counts only those jobs", async (t) => {
  const world = rentalWorld();
  const provider = await startProvider(t);
  writeSettings(world, enabled(provider, { ceiling: projectedCost(1) * 1.5 }));
  const stages = [
    stage("shape", { worker: "gpu", placement: "rented" }),
    stage("retopo", { worker: "gpu", placement: "rented", needs: ["shape"] }),
  ];
  assert.equal(addBatch(world, rentedBatch("b3", ["anvil"], {}, { stages, stop_after: "shape" })).code, 0);

  const { events, report } = await runWithin(world);
  assert.deepEqual(report.refused, []);
  const checked = events.filter((event) => event.type === "assetsmith.stage.checked").map((event) => event.subject);
  assert.deepEqual(checked, ["anvil/shape"]);
});
