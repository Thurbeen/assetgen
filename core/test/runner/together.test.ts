import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import type { GpuProbe } from "../../src/runner/gpu.ts";
import { addToQueue } from "../../src/runner/queue.ts";
import { runQueue } from "../../src/runner/runner.ts";
import { batch, capture, idleGpu, makeWorld, readManifestJson, stage, type World } from "./support.ts";

type Posted = { job_key: string; asset: string; stage: string; output_dir: string };

const WORKER_PID = 4141;

function batchWorker(world: World, refuse = false) {
  const batches: string[][] = [];
  const known = new Map<string, Posted>();
  const server = createServer((request, response) => {
    const reply = (status: number, body: object) =>
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (request.method === "POST") {
      let text = "";
      request.on("data", (chunk) => (text += chunk));
      request.on("end", () => {
        if (request.url !== "/batches") return reply(404, { error: "this worker takes batches only" });
        if (refuse) return reply(503, { error: "the model is not there" });
        const { jobs } = JSON.parse(text) as { jobs: Posted[] };
        batches.push(jobs.map((job) => `${job.asset}/${job.stage}`));
        for (const job of jobs) known.set(job.job_key, job);
        reply(202, { job_keys: jobs.map((job) => job.job_key) });
      });
      return;
    }
    if (request.url === "/gpu") return reply(200, { pids: [WORKER_PID] });
    const job = known.get(request.url?.replace("/jobs/", "") ?? "");
    if (!job) return reply(404, { error: "no such job" });
    const bytes = `${job.stage} of ${job.asset}`;
    const out = join(world.store, "_pipeline", "jobs", job.job_key, job.output_dir);
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "made.txt"), bytes);
    reply(200, {
      version: 2,
      job_key: job.job_key,
      status: "ok",
      outputs: { "made.txt": createHash("sha256").update(bytes).digest("hex") },
      metrics: {},
      model_revision: "rev-1",
      tool_versions: {},
    });
  });
  return {
    server,
    batches,
    listen: () =>
      new Promise<string>((resolve) =>
        server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)),
      ),
  };
}

const together = (world: World, url: string, most: number, minVramMib = 0) =>
  batch(
    world,
    "b1",
    ["hero", "crate", "sword", "shield", "lamp"],
    [stage("concept", { worker: "remote" }), stage("views", { worker: "remote", needs: ["concept"] })],
    {
      workers: {
        remote: {
          transport: { kind: "http", url, poll_ms: 5, batch: most },
          tool: { name: "remote", version: "2.0.0" },
          image: null,
          variants: { default: { min_vram_mib: minVramMib } },
        },
      },
    },
  );

const run = (world: World, gpu: GpuProbe = idleGpu) =>
  runQueue({
    store: world.store,
    publish: capture().publish,
    gpu,
    gpuLock: world.env.ASSETSMITH_GPU_LOCK ?? "",
    commit: "testcommit",
  });

test("a worker that takes batches is sent the jobs that can start together, up to the size it names", async () => {
  const world = makeWorld();
  const worker = batchWorker(world);
  addToQueue(world.store, together(world, await worker.listen(), 3));
  try {
    const report = await run(world);
    assert.deepEqual(report.failed, []);
    assert.equal(report.ran, 10);
    assert.deepEqual(
      worker.batches.map((jobs) => jobs.map((job) => job.split("/")[1])),
      [
        ["concept", "concept", "concept"],
        ["views", "views", "views"],
        ["concept", "concept"],
        ["views", "views"],
      ],
    );
    assert.deepEqual(
      worker.batches.flat().sort(),
      ["hero", "crate", "sword", "shield", "lamp"].flatMap((asset) => [`${asset}/concept`, `${asset}/views`]).sort(),
    );
    assert.equal(readManifestJson(world, "lamp").rounds.r1?.stages.views?.state, "checked");
  } finally {
    worker.server.close();
  }
});

test("when the worker refuses a batch, every job of it fails with the worker's answer", async () => {
  const world = makeWorld();
  const worker = batchWorker(world, true);
  addToQueue(world.store, together(world, await worker.listen(), 5));
  try {
    const report = await run(world);
    assert.deepEqual(report.failed.map((failure) => failure.asset).sort(), [
      "crate",
      "hero",
      "lamp",
      "shield",
      "sword",
    ]);
    assert.match(report.failed[0]?.error ?? "", /\/batches answered 503: .*the model is not there/);
  } finally {
    worker.server.close();
  }
});

test("jobs sent together wait together while another process uses the GPU, and none is sent", async () => {
  const world = makeWorld();
  const worker = batchWorker(world);
  addToQueue(world.store, together(world, await worker.listen(), 5, 6000));
  try {
    const busy: GpuProbe = async () => ({
      total_vram_mib: 8192,
      users: [{ pid: 4242, name: "python", used_mib: 5000 }],
    });
    const report = await run(world, busy);
    assert.deepEqual(report.failed, []);
    assert.equal(
      report.waiting.filter((waiting) => /the GPU is in use by python \(pid 4242, 5000 MiB\)/.test(waiting.reason))
        .length,
      5,
    );
    assert.deepEqual(worker.batches, []);
  } finally {
    worker.server.close();
  }
});

test("the memory the worker's own process holds on the GPU between batches does not hold its next batch", async () => {
  const world = makeWorld();
  const worker = batchWorker(world);
  addToQueue(world.store, together(world, await worker.listen(), 5, 6000));
  try {
    const itsOwnContext: GpuProbe = async () => ({
      total_vram_mib: 8192,
      users: [{ pid: WORKER_PID, name: "python", used_mib: 420 }],
    });
    const report = await run(world, itsOwnContext);
    assert.deepEqual(report.waiting, []);
    assert.equal(report.ran, 10);
  } finally {
    worker.server.close();
  }
});
