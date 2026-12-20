import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Job, JobResult } from "../../src/documents.ts";
import { adoptOutputs } from "../../src/runner/runner.ts";
import { readStamp } from "../../src/stamp.ts";
import { scratchFolder, writePng } from "../mesh/shapes.ts";
import { makeWorld } from "./support.ts";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

test("adopting a stamped output leaves the worker's file as its result names it, so an earlier result can be adopted again", async () => {
  const world = makeWorld();
  const dir = scratchFolder();
  mkdirSync(join(dir, "out"));
  const worker = readFileSync(writePng(join(dir, "out"), "front", 2, 2, () => [10, 20, 30, 255]));
  const job: Job = {
    version: 2,
    job_key: "a".repeat(64),
    asset: "lantern",
    round: "r1",
    stage: "concept",
    inputs: {},
    params: { seed: 7 },
    tool: { name: "fake", version: "1.0.0" },
    image: null,
    assetgen_commit: "testcommit",
    output_dir: "out",
  };
  const result: JobResult = {
    version: 2,
    job_key: job.job_key,
    status: "ok",
    outputs: { "front.png": sha256(worker) },
    metrics: {},
    model_revision: null,
    tool_versions: { fake: "1.0.0" },
  };

  const adopted = await adoptOutputs(world.store, dir, "props-1", job, result);
  assert.deepEqual(readFileSync(join(dir, "out", "front.png")), worker);
  const stored = join(world.store, "lantern", "concept", "r1", "front.png");
  assert.equal(adopted["concept/r1/front.png"], sha256(readFileSync(stored)));
  assert.equal(readStamp(stored)?.run, "props-1");

  assert.deepEqual(await adoptOutputs(world.store, dir, "props-1", job, result), adopted);
});
