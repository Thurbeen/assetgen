import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunReport } from "../src/runner/runner.ts";
import { creations } from "../test/rental/support.ts";
import { cli, cliJson, cliStart, until } from "../test/runner/support.ts";
import { denseWorld, endGroup, recordOf, startStandIn } from "./support.ts";

test("a worker that dies has its machine deleted, and the next run draws the batch on another", async (t) => {
  const { world, provider, worker } = await denseWorld(t, { standIn: ["--stand-in-fault", "structure=stall"] });
  cli(world, "resume", "--batch", "dense-1");
  const running = cliStart(world, "run");
  await until(() => recordOf(world, "lantern-0", "trellis-2-seed-1")?.state === "running", "the job to run");

  endGroup(worker.process);
  await running.exited;

  assert.equal(recordOf(world, "lantern-0", "trellis-2-seed-1")?.state, "failed");
  assert.deepEqual((await provider.state()).pods, []);

  const healthy = await startStandIn(t);
  await provider.behave({ worker_port: healthy.port });
  const again = cliJson<RunReport>(world, "run");

  assert.equal(again.code, 0, again.stderr + JSON.stringify(again.report));
  assert.equal(creations(await provider.state()).length, 2);
  assert.deepEqual((await provider.state()).pods, []);
});
