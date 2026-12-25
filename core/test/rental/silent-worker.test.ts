import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { RunReport } from "../../src/runner/runner.ts";
import { addBatch, cliJson } from "../runner/support.ts";
import {
  enabled,
  instanceRecords,
  rentalWorld,
  rentedBatch,
  rentedWorker,
  startProvider,
  writeSettings,
} from "./support.ts";

type Behaviour = Parameters<typeof startProvider>[1];

async function drawTwo(t: TestContext, behaviour: Behaviour, params = {}, rental = {}) {
  const world = rentalWorld();
  world.env["THURCAST_REQUEST_TIMEOUT_MS"] = "300";
  const provider = await startProvider(t, behaviour);
  writeSettings(world, enabled(provider));
  addBatch(world, rentedBatch("b1", ["anvil", "barrel"], params, { workers: { gpu: rentedWorker(rental) } }));
  const run = cliJson<RunReport>(world, "run");
  return { world, provider, run, state: await provider.state() };
}

test("a job the worker never answered for is sent again, and the whole batch is drawn", async (t) => {
  const { run, state } = await drawTwo(t, { silent_posts: 1 });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(state.completed.length, 2);
});

test("a job whose answer was lost is not sent twice while the worker draws it", async (t) => {
  const { run, state } = await drawTwo(t, { lost_post_answers: 1 }, { sleep_ms: 1500 });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(state.posts.length, 2);
});

test("a job is not sent again while the worker does not say whether it has it", async (t) => {
  const { run, state } = await drawTwo(t, { lost_post_answers: 1, silent_questions: 2 }, { sleep_ms: 3000 });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(state.posts.length, 2);
});

test("a job that ended before its lost answer was noticed is not drawn twice", async (t) => {
  const { run, state } = await drawTwo(t, { lost_post_answers: 1 });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(state.posts.length, 2);
});

test("an output that stops halfway is fetched again", async (t) => {
  const { run, state } = await drawTwo(t, { silent_outputs: 1 });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(state.completed.length, 2);
});

test("a job that passes its longest time ends the machine, and the next run draws the batch on another", async (t) => {
  const { world, provider, run, state } = await drawTwo(t, { never_finish: true }, {}, { max_job_seconds: 0.5 });
  assert.equal(run.code, 1);
  assert.deepEqual(state.pods, []);
  assert.equal(instanceRecords(world)[0]?.ended, "interrupted");
  assert.deepEqual(
    [run.report.failed, run.report.waiting].map((jobs) => jobs.map(({ asset }) => asset)),
    [["anvil"], ["barrel"]],
  );
  assert.match(run.report.failed[0]?.error ?? "", /did not end within 0.5 s/);

  await provider.behave({ never_finish: false });
  assert.equal(cliJson<RunReport>(world, "run").code, 0);
  assert.equal((await provider.state()).completed.length, 2);
});
