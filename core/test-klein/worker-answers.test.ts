import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { Job } from "../src/documents.ts";
import { KLEIN_TOOL } from "../src/workers/klein/index.ts";
import { makeWorld } from "../test/runner/support.ts";
import { type JobResult, type StandInWorker, startStandInWorker } from "./support.ts";

const ACCEPTED = 202;
const POLL_MS = 10;

const keyOf = (name: string) => createHash("sha256").update(name).digest("hex");

const job = (name: string, output: string, prompt: string): Job => ({
  version: 2,
  job_key: keyOf(name),
  asset: "crate",
  round: "r1",
  stage: "concept",
  inputs: {},
  params: { seed: 1, width: 64, height: 64, steps: 1, draws: [{ output, prompt, references: [] }] },
  tool: KLEIN_TOOL,
  image: null,
  assetgen_commit: "testcommit",
  output_dir: "out",
});

async function firstAnswer(worker: StandInWorker, key: string): Promise<JobResult> {
  for (;;) {
    const response = await fetch(`${worker.url}/jobs/${key}`);
    if (response.status !== ACCEPTED) return (await response.json()) as JobResult;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

test("a job posted again under the same key is answered with its own result, never with the one of the job it replaced", async () => {
  const worker = await startStandInWorker(makeWorld());
  assert.equal(await worker.post("/jobs", job("same-key", "first.png", "One crate [stand-in takes 400 ms]")), ACCEPTED);
  assert.equal(
    await worker.post("/jobs", job("same-key", "second.png", "One crate [stand-in takes 400 ms]")),
    ACCEPTED,
  );
  const answer = await firstAnswer(worker, keyOf("same-key"));
  assert.equal(answer.status, "ok");
  assert.deepEqual(Object.keys(answer.outputs), ["second.png"]);
});

test("a job that is still running is answered with what the worker does for it", async () => {
  const worker = await startStandInWorker(makeWorld());
  const key = keyOf("slow");
  assert.equal(await worker.post("/jobs", job("slow", "slow.png", "One crate [stand-in takes 400 ms]")), ACCEPTED);
  const phases = new Set<string>();
  for (;;) {
    const response = await fetch(`${worker.url}/jobs/${key}`);
    if (response.status !== ACCEPTED) break;
    const { phase } = (await response.json()) as { phase?: string };
    if (phase) phases.add(phase);
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  assert.ok(phases.has("compute"), [...phases].join());
});

test("every job of a batch is answered with the fault that ended it, even when releasing the model fails as well", async () => {
  const worker = await startStandInWorker(makeWorld());
  const jobs = [
    job("breaks", "breaks.png", "One crate [stand-in breaks] [stand-in cannot release]"),
    job("after-it", "after-it.png", "One hero"),
  ];
  assert.equal(await worker.post("/batches", { jobs }), ACCEPTED);
  for (const key of ["breaks", "after-it"]) {
    const answer = await firstAnswer(worker, keyOf(key));
    assert.equal(answer.status, "failed");
    assert.match(answer.error ?? "", /the batch ended before this job was drawn: StandInBroke/);
  }
});

test("a finished job's outputs are served by name, and nothing its result does not name", async () => {
  const worker = await startStandInWorker(makeWorld());
  const key = keyOf("served");
  assert.equal(await worker.post("/jobs", job("served", "made.png", "One crate")), ACCEPTED);
  const answer = await firstAnswer(worker, key);

  const served = await fetch(`${worker.url}/jobs/${key}/outputs/made.png`);
  assert.equal(served.status, 200);
  const bytes = Buffer.from(await served.arrayBuffer());
  assert.equal(createHash("sha256").update(bytes).digest("hex"), answer.outputs["made.png"]);
  for (const name of ["other.png", "..%2Fjob.json", "../job.json"])
    assert.equal((await fetch(`${worker.url}/jobs/${key}/outputs/${name}`)).status, 404, name);
  assert.equal((await fetch(`${worker.url}/jobs/${keyOf("unknown")}/outputs/made.png`)).status, 404);
});
