import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runQueue } from "../../src/runner/runner.ts";
import { addBatch, capture, idleGpu, stage } from "../runner/support.ts";
import { enabled, rentalWorld, rentedBatch, startProvider, writeSettings } from "./support.ts";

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
