import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { addToQueue } from "../../src/runner/queue.ts";
import { runQueue } from "../../src/runner/runner.ts";
import type { GpuProbe } from "../../src/runner/gpu.ts";
import {
  batch,
  capture,
  cliStartWith,
  fakeWorker,
  idleGpu,
  makeWorld,
  readManifestJson,
  stage,
  started,
  until,
  type World,
} from "./support.ts";

type Posted = { job_key: string; asset: string; stage: string; output_dir: string };

function fakeHttpWorker(
  world: World,
  options: {
    pollsBeforeDone: number;
    answer?: (job: Posted) => object;
    breakBodyOf?: string;
    failNextPoll?: boolean;
    tornOutputUntilPost?: number;
  },
) {
  const gate = { open: true };
  const jobs = new Map<string, { job: Posted; polls: number }>();
  const posts: string[] = [];
  const server: Server = createServer((request, response) => {
    const reply = (status: number, body: object) =>
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (request.method === "POST" && request.url === "/jobs") {
      let text = "";
      request.on("data", (chunk) => (text += chunk));
      request.on("end", () => {
        const job = JSON.parse(text) as Posted;
        posts.push(`${job.asset}/${job.stage}`);
        jobs.set(job.job_key, { job, polls: 0 });
        reply(202, { job_key: job.job_key });
      });
      return;
    }
    const known = jobs.get(request.url?.replace("/jobs/", "") ?? "");
    if (!known) return reply(404, { error: "no such job" });
    known.polls += 1;
    if (options.breakBodyOf === known.job.asset) {
      response.writeHead(200, { "content-type": "application/json", "content-length": "5000" });
      response.write('{"version": 2,');
      return void response.socket?.destroy();
    }
    if (options.failNextPoll) {
      options.failNextPoll = false;
      return reply(500, { error: "busy" });
    }
    if (!gate.open || known.polls <= options.pollsBeforeDone) return reply(202, { job_key: known.job.job_key });
    if (options.answer) return reply(200, options.answer(known.job));
    const dir = join(world.store, "_pipeline", "jobs", known.job.job_key);
    const bytes = `${known.job.stage} of ${known.job.asset} over http`;
    mkdirSync(join(dir, known.job.output_dir), { recursive: true });
    writeFileSync(
      join(dir, known.job.output_dir, "made.txt"),
      posts.length < (options.tornOutputUntilPost ?? 0) ? "torn" : bytes,
    );
    reply(200, {
      version: 2,
      job_key: known.job.job_key,
      status: "ok",
      outputs: { "made.txt": createHash("sha256").update(bytes).digest("hex") },
      metrics: {},
      model_revision: "rev-1",
      tool_versions: {},
    });
  });
  return {
    server,
    posts,
    gate,
    listen: () =>
      new Promise<string>((resolve) =>
        server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)),
      ),
  };
}

const httpBatch = (world: World, url: string, assets = ["anvil"]) =>
  batch(world, "b1", assets, [stage("concept", { worker: "remote" })], {
    workers: {
      remote: {
        transport: { kind: "http", url, poll_ms: 5 },
        tool: { name: "remote", version: "2.0.0" },
        image: `sha256:${"a".repeat(64)}`,
        variants: { default: { min_vram_mib: 0 } },
      },
    },
  });

const run = (world: World) =>
  runQueue({
    store: world.store,
    publish: capture().publish,
    gpu: idleGpu,
    gpuLock: world.env.ASSETSMITH_GPU_LOCK ?? "",
    commit: "testcommit",
  });

test("an HTTP worker gets the job by POST and the runner polls for its result", async () => {
  const world = makeWorld();
  const worker = fakeHttpWorker(world, { pollsBeforeDone: 2 });
  addToQueue(world.store, httpBatch(world, await worker.listen()));
  try {
    const report = await run(world);
    assert.equal(report.ok, true, JSON.stringify(report.failed));
    assert.deepEqual(worker.posts, ["anvil/concept"]);
    assert.equal(
      readFileSync(join(world.store, "anvil", "concept", "r1", "made.txt"), "utf8"),
      "concept of anvil over http",
    );
    const record = readManifestJson(world, "anvil").rounds.r1?.stages.concept;
    assert.equal(record?.state, "checked");
    assert.equal(record?.provenance.model_revision, "rev-1");
  } finally {
    worker.server.close();
  }
});

test("a result that breaks the job-result schema fails the job with the field named", async () => {
  const world = makeWorld();
  const worker = fakeHttpWorker(world, {
    pollsBeforeDone: 0,
    answer: (job) => ({ version: 2, job_key: job.job_key, status: "ok", outputs: {}, metrics: {} }),
  });
  addToQueue(world.store, httpBatch(world, await worker.listen()));
  try {
    const report = await run(world);
    assert.match(report.failed[0]?.error ?? "", /\/model_revision is missing/);
  } finally {
    worker.server.close();
  }
});

test("a worker that cannot be reached fails the job and says where", async () => {
  const world = makeWorld();
  addToQueue(world.store, httpBatch(world, "http://127.0.0.1:9"));
  const report = await run(world);
  assert.match(report.failed[0]?.error ?? "", /http:\/\/127\.0\.0\.1:9/);
});

test("a job posted by a killed runner is not posted again, even from another commit", async () => {
  const world = makeWorld();
  const worker = fakeHttpWorker(world, { pollsBeforeDone: 0 });
  worker.gate.open = false;
  addToQueue(world.store, httpBatch(world, await worker.listen()));
  try {
    const first = cliStartWith(world, {}, "run");
    await until(() => worker.posts.length === 1, "the job to be posted");
    first.child.kill("SIGKILL");
    await first.exited;
    worker.gate.open = true;

    assert.equal(await cliStartWith(world, { ASSETSMITH_COMMIT: "a-later-commit" }, "run").exited, 0);

    assert.deepEqual(worker.posts, ["anvil/concept"]);
    const record = readManifestJson(world, "anvil").rounds.r1?.stages.concept;
    assert.equal(record?.state, "checked");
    assert.equal(record?.provenance.assetgen_commit, "testcommit");
  } finally {
    worker.server.close();
  }
});

test("a GPU job is not started when the card cannot be probed once the lock is held", async () => {
  const world = makeWorld();
  addToQueue(
    world.store,
    batch(world, "b1", ["anvil"], [stage("shape")], { workers: { fake: fakeWorker(world, 6000) } }),
  );
  const answers = [
    { total_vram_mib: 8192, users: [] },
    { total_vram_mib: null, users: [] },
  ];
  const flaky: GpuProbe = async () => answers.shift() ?? { total_vram_mib: null, users: [] };
  const report = await runQueue({
    store: world.store,
    publish: capture().publish,
    gpu: flaky,
    gpuLock: world.env.ASSETSMITH_GPU_LOCK ?? "",
    commit: "testcommit",
  });
  assert.match(report.failed[0]?.error ?? "", /no local card was found/);
  assert.deepEqual(started(world), []);
});

test("a result body that breaks off fails that job and the other asset still runs", async () => {
  const world = makeWorld();
  const worker = fakeHttpWorker(world, { pollsBeforeDone: 0, breakBodyOf: "anvil" });
  addToQueue(world.store, httpBatch(world, await worker.listen(), ["anvil", "barrel"]));
  try {
    const report = await run(world);
    assert.deepEqual(
      report.failed.map((f) => f.asset),
      ["anvil"],
    );
    assert.match(report.failed[0]?.error ?? "", /cannot (reach the worker at|read the answer of)/);
    assert.equal(readManifestJson(world, "barrel").rounds.r1?.stages.concept?.state, "checked");
  } finally {
    worker.server.close();
  }
});

test("a job whose poll failed once is not posted again by the next run while the worker knows it", async () => {
  const world = makeWorld();
  const worker = fakeHttpWorker(world, { pollsBeforeDone: 0, failNextPoll: true });
  addToQueue(world.store, httpBatch(world, await worker.listen()));
  try {
    assert.match((await run(world)).failed[0]?.error ?? "", /answered 500/);
    const again = await run(world);
    assert.equal(again.ok, true, JSON.stringify(again.failed));
    assert.deepEqual(worker.posts, ["anvil/concept"]);
    assert.equal(readManifestJson(world, "anvil").rounds.r1?.stages.concept?.state, "checked");
  } finally {
    worker.server.close();
  }
});

test("a job the worker reports as failed is posted again by the next run", async () => {
  const world = makeWorld();
  const worker = fakeHttpWorker(world, {
    pollsBeforeDone: 0,
    answer: (job) => ({
      version: 2,
      job_key: job.job_key,
      status: "failed",
      outputs: {},
      metrics: {},
      model_revision: null,
      tool_versions: {},
      error: "out of memory",
    }),
  });
  addToQueue(world.store, httpBatch(world, await worker.listen()));
  try {
    await run(world);
    await run(world);
    assert.equal(worker.posts.length, 2);
  } finally {
    worker.server.close();
  }
});

test("a job whose result names bytes the worker did not write is posted again by the next run", async () => {
  const world = makeWorld();
  const worker = fakeHttpWorker(world, { pollsBeforeDone: 0, tornOutputUntilPost: 2 });
  addToQueue(world.store, httpBatch(world, await worker.listen()));
  try {
    assert.match((await run(world)).failed[0]?.error ?? "", /made.txt is not the file the result names/);
    const again = await run(world);
    assert.equal(again.ok, true, JSON.stringify(again.failed));
    assert.equal(worker.posts.length, 2);
    assert.equal(readManifestJson(world, "anvil").rounds.r1?.stages.concept?.state, "checked");
  } finally {
    worker.server.close();
  }
});

test("a result the worker still holds for a job this store has no folder for is not taken up", async () => {
  const world = makeWorld();
  const worker = fakeHttpWorker(world, { pollsBeforeDone: 0, tornOutputUntilPost: 2 });
  addToQueue(world.store, httpBatch(world, await worker.listen()));
  try {
    await run(world);
    rmSync(join(world.store, "_pipeline", "jobs"), { recursive: true, force: true });
    const again = await run(world);
    assert.equal(again.ok, true, JSON.stringify(again.failed));
    assert.equal(worker.posts.length, 2);
  } finally {
    worker.server.close();
  }
});
