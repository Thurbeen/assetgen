import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { GpuProbe } from "../src/runner/gpu.ts";
import type { ProjectConfig } from "../src/workers/klein/index.ts";
import { after } from "node:test";
import type { JobResult } from "../src/documents.ts";
import { addToQueue } from "../src/runner/queue.ts";
import { runQueue, type RunReport } from "../src/runner/runner.ts";
import type { Batch } from "../src/runner/schema.ts";
import { capture, idleGpu, makeWorld, type World } from "../test/runner/support.ts";

export const WORKER_DIR = join(import.meta.dirname, "..", "..", "workers", "klein");
export const PYTHON = process.env.THURCAST_KLEIN_PYTHON ?? join(WORKER_DIR, ".venv", "bin", "python");
const LISTENING = /listening on (http:\S+)/;

const started: ChildProcess[] = [];
after(() => {
  for (const child of started) child.kill("SIGKILL");
});

export type StandInWorker = {
  url: string;
  status: () => Promise<WorkerStatus>;
  get: (path: string) => Promise<unknown>;
  post: (path: string, body: unknown) => Promise<number>;
};
export type WorkerStatus = {
  batches: { jobs: string[]; loads: { encoder: number; denoiser: number } }[];
  busy: boolean;
};

export async function startStandInWorker(
  world: World,
  jobsDir = join(world.store, "_pipeline", "jobs"),
): Promise<StandInWorker> {
  if (!existsSync(PYTHON))
    throw new Error(`${PYTHON} is not there: run uv sync --locked in workers/klein, or set THURCAST_KLEIN_PYTHON`);
  const child = spawn(
    PYTHON,
    [
      join(WORKER_DIR, "worker.py"),
      "--jobs-dir",
      jobsDir,
      "--port",
      "0",
      "--model",
      "stand-in",
      "--sample-seconds",
      "0.02",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  started.push(child);
  let said = "";
  const url = await new Promise<string>((resolve, reject) => {
    child.stdout.on("data", (chunk) => {
      said += chunk;
      const listening = LISTENING.exec(said);
      if (listening?.[1]) resolve(listening[1]);
    });
    child.stderr.on("data", (chunk) => (said += chunk));
    child.on("exit", (code) => reject(new Error(`the klein worker ended with exit code ${code}: ${said}`)));
  });
  const get = async (path: string) => (await fetch(`${url}${path}`)).json();
  const post = async (path: string, body: unknown) =>
    (
      await fetch(`${url}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })
    ).status;
  return { url, get, post, status: async () => (await get("/status")) as WorkerStatus };
}

export async function world(): Promise<{ world: World; worker: StandInWorker }> {
  const made = makeWorld();
  return { world: made, worker: await startStandInWorker(made) };
}

export const queue = (world: World, batch: Batch) => addToQueue(world.store, batch);

export function run(world: World, gpu: GpuProbe = idleGpu): Promise<RunReport> {
  return runQueue({
    store: world.store,
    publish: capture().publish,
    gpu,
    gpuLock: world.env.THURCAST_GPU_LOCK ?? "",
    commit: "testcommit",
  });
}

export type { JobResult };

export const PROFILE: ProjectConfig = {
  name: "Fixture",
  canvas: { width: 768, height: 1024, square_side: 1024, steps: 4 },
  style: { concept: "plain test style", edit: "Redraw this subject." },
  framing: "Entirely in frame, on a plain background.",
  consistency: "Same subject, same design.",
  front_phrases: ["facing the viewer", "seen from the front"],
  facing_redraws: 2,
  pose: { humanoid: "A" },
  kinds: {
    hero: { body: "object", views: ["back", "left", "right"] },
    crate: { body: "object", square: true, views: ["back", "left", "right", "top"] },
  },
};
