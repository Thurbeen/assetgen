import assert from "node:assert/strict";
import { test } from "node:test";
import { readQueue, writeEntry } from "../src/runner/queue.ts";
import type { RunReport } from "../src/runner/runner.ts";
import { creations, instanceRecords } from "../test/rental/support.ts";
import { cli, cliJson } from "../test/runner/support.ts";
import { changeRental, denseWorld, recordOf } from "./support.ts";

const STAGE = "trellis-2-seed-1";
const LIMITS = ["--stand-in-limits", "15,5"];

for (const memory of [[], ["--stand-in-memory", "40,100"]])
  test(`a piece that hangs fails alone and the next ones are made on the same machine${memory.length > 0 ? ", also when two share it" : ""}`, async (t) => {
    const standIn = ["--stand-in-fault", "texture=stall:2", ...LIMITS, ...memory];
    const { world, provider } = await denseWorld(t, { pictures: 4, models: "trellis-2", standIn });
    changeRental(world, { max_job_seconds: 60 });
    cli(world, "resume", "--batch", "dense-1");

    const ran = cliJson<RunReport>(world, "run");

    assert.equal(ran.code, 1, ran.stderr);
    const pieces = [0, 1, 2, 3].map((index) => recordOf(world, `lantern-${index}`, STAGE));
    assert.deepEqual(
      pieces.map((piece) => piece?.state),
      ["checked", "failed", "checked", "checked"],
    );
    assert.match(pieces[1]?.error ?? "", /^given up after \d+ s in the step texture: .*its limit of \d+ s/);
    const state = await provider.state();
    assert.equal(creations(state).length, 1);
    assert.deepEqual(state.pods, []);
    assert.equal(instanceRecords(world)[0]?.ended, "drained");
  });

test("two pieces in a row that hang end the batch: the machine is deleted and the rest waits", async (t) => {
  const standIn = ["--stand-in-fault", "texture=stall:23", ...LIMITS];
  const { world, provider } = await denseWorld(t, { pictures: 5, models: "trellis-2", standIn });
  changeRental(world, { max_job_seconds: 60 });
  cli(world, "resume", "--batch", "dense-1");

  const ran = cliJson<RunReport>(world, "run");

  assert.equal(ran.code, 1, ran.stderr);
  assert.deepEqual(
    [0, 1, 2, 3, 4].map((index) => recordOf(world, `lantern-${index}`, STAGE)?.state),
    ["checked", "failed", "failed", undefined, undefined],
  );
  assert.match(recordOf(world, "lantern-2", STAGE)?.error ?? "", /^given up after \d+ s/);
  assert.equal(ran.report.waiting.length, 2);
  for (const { reason } of ran.report.waiting) assert.match(reason, /two pieces in a row/);
  const state = await provider.state();
  assert.equal(creations(state).length, 1);
  assert.deepEqual(state.pods, []);
});

test("the seconds the list gives a picture are its limit", async (t) => {
  const { world } = await denseWorld(t, { models: "trellis-2", standIn: ["--stand-in-fault", "texture=stall"] });
  const [entry] = readQueue(world.store);
  assert.ok(entry?.batch.assets[0]);
  Object.assign(entry.batch.assets[0], { longest_seconds: 2 });
  writeEntry(world.store, entry);
  changeRental(world, { max_job_seconds: 60 });
  cli(world, "resume", "--batch", "dense-1");

  assert.equal(cli(world, "run").code, 1);

  assert.match(recordOf(world, "lantern-0", STAGE)?.error ?? "", /^given up after 2 s in the step texture: .*2 s/);
});
