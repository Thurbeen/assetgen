import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunReport } from "../src/runner/runner.ts";
import { instanceRecords } from "../test/rental/support.ts";
import { cli, cliJson } from "../test/runner/support.ts";
import { changeRental, denseWorld, recordOf } from "./support.ts";

test("a GPU that is full fails that job with the resolution and the step, and the first model's mesh is kept", async (t) => {
  const { world, provider } = await denseWorld(t, { standIn: ["--stand-in-fault", "refine_1536=oom"] });
  cli(world, "resume", "--batch", "dense-1");

  const ran = cliJson<RunReport>(world, "run");

  assert.equal(ran.code, 1);
  assert.equal(ran.report.failed.length, 1);
  assert.match(
    ran.report.failed[0]?.error ?? "",
    /the GPU ran out of memory at resolution 1536 in the step refine_1536; nothing was drawn at a lower resolution/,
  );
  assert.equal(recordOf(world, "lantern-0", "trellis-2-seed-1")?.state, "checked");
  assert.deepEqual((await provider.state()).pods, []);
});

test("a ComfyUI that dies fails its job and says how it ended", async (t) => {
  const { world, provider } = await denseWorld(t, { standIn: ["--stand-in-fault", "structure=die"] });
  cli(world, "resume", "--batch", "dense-1");

  const ran = cliJson<RunReport>(world, "run");

  assert.equal(ran.code, 1);
  assert.match(ran.report.failed[0]?.error ?? "", /ComfyUI ended during the job with signal SIGKILL/);
  assert.deepEqual((await provider.state()).pods, []);
});

test("a batch is cut at its own max cost while a job still runs, and its machine is deleted", async (t) => {
  const dollarsPerSecond = 3600;
  const { world, provider } = await denseWorld(t, {
    price: dollarsPerSecond,
    standIn: ["--stand-in-fault", "structure=stall"],
  });
  changeRental(world, { startup_seconds: 0, seconds_per_job: 0.01, max_cost: 2 });
  cli(world, "resume", "--batch", "dense-1");

  const ran = cliJson<RunReport>(world, "run");

  assert.equal(ran.code, 1);
  assert.match(
    ran.report.failed[0]?.error ?? "",
    /the limit of batch dense-1 .* was reached: the instance .* was deleted/,
  );
  assert.equal(instanceRecords(world)[0]?.ended, "budget");
  assert.deepEqual((await provider.state()).pods, []);
});
