import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runnerLockName, tryLock } from "../src/runner/lock.ts";
import { rentalsReport } from "../src/rentals-report.ts";
import { addBatch, batch, makeWorld, stage } from "./runner/support.ts";

const instance = (name: string, more: object) => ({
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
  price_per_hour: 0.6,
  projected_seconds: 60,
  running_at: new Date(Date.now() - 600_000).toISOString(),
  deleted_at: null,
  jobs: [],
  sampled: [],
  ...more,
});

test("a pod whose batch is marked running is forgotten once no runner holds the store", async () => {
  const world = makeWorld();
  assert.equal(addBatch(world, batch(world, "b1", ["anvil"], [stage("shape")])).code, 0);
  const entry = join(world.store, "_pipeline", "queue", "b1.json");
  writeFileSync(entry, JSON.stringify({ ...JSON.parse(readFileSync(entry, "utf8")), state: "running" }));
  const instances = join(world.store, "_pipeline", "rentals", "instances");
  mkdirSync(instances, { recursive: true });
  writeFileSync(
    join(instances, "live.json"),
    JSON.stringify(instance("live", { created_at: new Date(Date.now() - 660_000).toISOString() })),
  );
  writeFileSync(join(instances, "broken.json"), JSON.stringify(instance("broken", { created_at: "yesterday" })));

  const crashed = rentalsReport(world.store);
  assert.equal(crashed.instances.find((i) => i.name === "live")?.forgotten, true, "the runner that ran it is gone");
  assert.deepEqual(crashed.unreadable, ["broken.json"]);
  assert.ok(Number.isFinite(crashed.spent));

  const runner = await tryLock(runnerLockName(world.store), "test runner");
  assert.ok("release" in runner);
  try {
    assert.equal(rentalsReport(world.store).instances.find((i) => i.name === "live")?.forgotten, false);
  } finally {
    await runner.release();
  }
});
