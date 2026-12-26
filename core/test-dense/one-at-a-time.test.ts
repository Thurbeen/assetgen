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
  const withPeak = assets.filter((asset) => "peak_gpu_memory_mib" in measurementOf(world, asset, STAGE));
  return { mostAtOnce, withPeak };
}

test("pieces are drawn one at a time, and each tells its own peak", async (t) => {
  const { mostAtOnce, withPeak } = await drawn(t, "--stand-in-fault", "shape=slow");

  assert.equal(mostAtOnce, 1);
  assert.equal(withPeak.length, 4);
});
