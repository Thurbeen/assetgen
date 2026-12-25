import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { addBatch, cli, readManifestJson } from "../runner/support.ts";
import {
  enabled,
  instanceRecords,
  present,
  PRICE_PER_HOUR,
  RTX_4090,
  rentalWorld,
  rentedBatch,
  startProvider,
  writeSettings,
} from "./support.ts";

async function rentedStep(t: TestContext, params: Record<string, unknown>) {
  const world = rentalWorld();
  writeSettings(world, enabled(await startProvider(t)));
  addBatch(world, rentedBatch("b1", ["teapot"], params));
  cli(world, "run");
  const record = present(readManifestJson(world, "teapot").rounds.r1?.stages.shape);
  return { record, run: present(record.run), machine: present(instanceRecords(world)[0]) };
}

test("a rented step names its machine and costs its own time at the machine's price", async (t) => {
  const { record, run, machine } = await rentedStep(t, {});
  assert.equal(record.state, "checked");
  assert.deepEqual(run.where, {
    place: "rented",
    placement: "rented",
    provider: machine.provider,
    machine: machine.name,
    gpu: { name: RTX_4090, count: 1 },
  });
  assert.deepEqual(run.cost, {
    usd: (PRICE_PER_HOUR * present(run.seconds)) / 3600,
    price_per_hour: PRICE_PER_HOUR,
    basis: "its time on the rented machine",
  });
  assert.deepEqual(run.model, { revision: "fake-rev" });
});

test("a rented step that failed is recorded too, with the memory its worker reported", async (t) => {
  const { record, run, machine } = await rentedStep(t, {
    fail: "out of memory",
    device: { name: RTX_4090, memory_mib: 24564 },
  });
  assert.equal(record.state, "failed");
  assert.equal(record.provenance.model_revision, "fake-rev");
  assert.equal(run.where?.machine, machine.name);
  assert.deepEqual(run.where?.gpu, { name: RTX_4090, memory_mib: 24564, count: 1 });
  assert.equal(run.cost?.usd, (PRICE_PER_HOUR * present(run.seconds)) / 3600);
});
