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

test("spend per account follows each record's account, and a record with none counts for the first RunPod account", () => {
  const world = makeWorld();
  const pipeline = join(world.store, "_pipeline");
  writeFileSync(
    join(pipeline, "settings.json"),
    JSON.stringify({
      version: 3,
      rentals: {
        accounts: [
          { id: "studio", provider: "runpod", label: "Studio", enabled: true, ceiling: 20 },
          { id: "spare", provider: "runpod", label: "Spare", enabled: false },
        ],
        order: ["spare", "studio"],
      },
    }),
  );
  const instances = join(pipeline, "rentals", "instances");
  mkdirSync(instances, { recursive: true });
  const hourAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
  const billedOneHour = { created_at: hourAgo(2), running_at: hourAgo(2), deleted_at: hourAgo(1) };
  writeFileSync(join(instances, "a.json"), JSON.stringify(instance("a", { ...billedOneHour, account: "studio" })));
  writeFileSync(join(instances, "b.json"), JSON.stringify(instance("b", { ...billedOneHour, account: "spare" })));
  writeFileSync(join(instances, "c.json"), JSON.stringify(instance("c", billedOneHour)));
  const spend = rentalsReport(world.store).accounts.map(({ id, spent, ceiling, enabled }) => ({
    id,
    spent: Math.round(spent * 100) / 100,
    ceiling,
    enabled,
  }));
  assert.deepEqual(spend, [
    { id: "spare", spent: 0.6, ceiling: null, enabled: false },
    { id: "studio", spent: 1.2, ceiling: 20, enabled: true },
  ]);
});

test("settings that do not parse leave the spend per account empty and the rest of the report whole", () => {
  const world = makeWorld();
  writeFileSync(
    join(world.store, "_pipeline", "settings.json"),
    JSON.stringify({ version: 3, rentals: { accounts: "none" } }),
  );
  const report = rentalsReport(world.store);
  assert.deepEqual(report.accounts, []);
  assert.deepEqual(report.unreadable, []);
});
