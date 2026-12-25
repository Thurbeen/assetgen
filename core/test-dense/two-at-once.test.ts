import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { readInstances } from "../src/rental/ledger.ts";
import { cli, cliStart } from "../test/runner/support.ts";
import { denseWorld, measurementOf, recordOf } from "./support.ts";

const STAGE = "trellis-2-seed-1";

async function drawn(t: TestContext, ...standIn: string[]) {
  const pictures = 4;
  const { world, worker, provider } = await denseWorld(t, { pictures, models: "trellis-2", standIn });
  cli(world, "resume", "--batch", "dense-1");
  const running = cliStart(world, "run");
  let ended = false;
  const exited = running.exited.finally(() => (ended = true));
  let mostAtOnce = 0;
  while (!ended) {
    const drawing = readdirSync(worker.jobsDir).filter((job) =>
      existsSync(join(worker.jobsDir, job, "comfyui", "comfyui.log")),
    );
    mostAtOnce = Math.max(mostAtOnce, drawing.length);
    await sleep(10);
  }
  assert.equal(await exited, 0);
  const assets = Array.from({ length: pictures }, (_, index) => `lantern-${index}`);
  assert.deepEqual(
    assets.map((asset) => recordOf(world, asset, STAGE)?.state),
    assets.map(() => "checked"),
  );
  assert.deepEqual((await provider.state()).pods, []);
  const [machine] = readInstances(world.store);
  assert.ok(machine?.deleted_at && machine.running_at);
  const { model_load, compute, waiting } = machine.sampled;
  const lived = (Date.parse(machine.deleted_at) - Date.parse(machine.running_at)) / 1000;
  assert.ok(model_load + compute + waiting <= lived, `${JSON.stringify(machine.sampled)} in ${lived} s`);
  const alone = assets.filter((asset) => "peak_gpu_memory_mib" in measurementOf(world, asset, STAGE));
  return { mostAtOnce, alone };
}

test("the next piece is drawn beside the last one once a piece alone has shown that two fit", async (t) => {
  const { mostAtOnce, alone } = await drawn(t, "--stand-in-memory", "40,100", "--stand-in-fault", "shape=slow");

  assert.equal(mostAtOnce, 2);
  assert.ok(alone.includes("lantern-0") && alone.length < 4, `made alone: ${alone.join()}`);
});

test("pieces are drawn one at a time when two would not leave memory to spare", async (t) => {
  const { mostAtOnce, alone } = await drawn(t, "--stand-in-memory", "45,100", "--stand-in-fault", "shape=slow");

  assert.equal(mostAtOnce, 1);
  assert.equal(alone.length, 4);
});

for (const fault of ["oom", "die"])
  test(`a piece that runs out of memory beside another (${fault}) is made again alone, and none shares after it`, async (t) => {
    const { mostAtOnce, alone } = await drawn(
      t,
      "--stand-in-memory",
      "40,100",
      "--stand-in-fault",
      `shape=crowded-${fault}`,
    );

    assert.equal(mostAtOnce, 2);
    assert.ok(alone.includes("lantern-3"), alone.join());
  });
