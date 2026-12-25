import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Job } from "../src/documents.ts";
import { type Transferred, transferInputs } from "../src/runner/transport.ts";
import { makeWorld } from "../test/runner/support.ts";
import { startStandInWorker } from "./support.ts";

const JOB_KEY = "a".repeat(64);
const NAME = "preview/design-2.png";

test("the worker keeps an input sent to it in the job's folder and answers its sha256, so the runner can check it", async () => {
  const onThePod = mkdtempSync(join(tmpdir(), "pod-jobs-"));
  const worker = await startStandInWorker(makeWorld(), onThePod);
  const dir = mkdtempSync(join(tmpdir(), "runner-job-"));
  const bytes = Buffer.from("the approved preview");
  mkdirSync(join(dir, "inputs", "preview"), { recursive: true });
  writeFileSync(join(dir, "inputs", NAME), bytes);
  const job = {
    job_key: JOB_KEY,
    inputs: { [NAME]: { path: `inputs/${NAME}`, sha256: createHash("sha256").update(bytes).digest("hex") } },
  } as unknown as Job;
  const transferred: Transferred = { files: 0, bytes: 0, retries: 0, seconds: 0 };

  await transferInputs(worker.url, { dir, job, holdsGpu: false, workers: {} }, 10, transferred);

  assert.deepEqual(readFileSync(join(onThePod, JOB_KEY, "inputs", NAME)), bytes);
  assert.deepEqual(transferred, { files: 1, bytes: bytes.length, retries: 0, seconds: 0 });
});

test("the worker refuses with 400 an input name that climbs out of the job's folder, holds a NUL or sits under a file", async () => {
  const onThePod = mkdtempSync(join(tmpdir(), "pod-jobs-"));
  const worker = await startStandInWorker(makeWorld(), join(onThePod, "jobs"));
  const put = (name: string) =>
    fetch(`${worker.url}/jobs/${JOB_KEY}/inputs/${name}`, { method: "PUT", body: "refused" });
  assert.equal((await put("kept.png")).status, 200);

  for (const name of ["..%2F..%2F..%2Fescaped.png", "bad%00name.png", "kept.png/under.png"])
    assert.equal((await put(name)).status, 400, name);
  assert.equal(existsSync(join(onThePod, "escaped.png")), false);
});

test("the worker forgets only a finished job: an unknown key or a path is refused and nothing is removed", async () => {
  const jobsDir = join(mkdtempSync(join(tmpdir(), "pod-jobs-")), "jobs");
  const worker = await startStandInWorker(makeWorld(), jobsDir);
  await fetch(`${worker.url}/jobs/${JOB_KEY}/inputs/kept.png`, { method: "PUT", body: "kept" });

  for (const key of [JOB_KEY, "", "..%2Fjobs", "../jobs"])
    assert.equal((await fetch(`${worker.url}/jobs/${key}`, { method: "DELETE" })).status, 404, key);

  assert.equal(readFileSync(join(jobsDir, JOB_KEY, "inputs", "kept.png"), "utf8"), "kept");
});
