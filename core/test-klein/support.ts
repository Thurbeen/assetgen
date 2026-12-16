import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { GpuProbe } from "../src/runner/gpu.ts";
import type { KleinProfile } from "../src/workers/klein/index.ts";
import { after } from "node:test";
import type { JobResult } from "../src/documents.ts";
import { addToQueue } from "../src/runner/queue.ts";
import { runQueue, type RunReport } from "../src/runner/runner.ts";
import type { Batch } from "../src/runner/schema.ts";
import { capture, idleGpu, makeWorld, type World } from "../test/runner/support.ts";

const WORKER_DIR = join(import.meta.dirname, "..", "..", "workers", "klein");
const PYTHON = process.env.ASSETGEN_KLEIN_PYTHON ?? join(WORKER_DIR, ".venv", "bin", "python");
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

export async function startStandInWorker(world: World): Promise<StandInWorker> {
  if (!existsSync(PYTHON))
    throw new Error(`${PYTHON} is not there: run uv sync --locked in workers/klein, or set ASSETGEN_KLEIN_PYTHON`);
  const child = spawn(
    PYTHON,
    [
      join(WORKER_DIR, "worker.py"),
      "--jobs-dir",
      join(world.store, "_pipeline", "jobs"),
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
    gpuLock: world.env.ASSETGEN_GPU_LOCK ?? "",
    commit: "testcommit",
  });
}

export type { JobResult };

const IN_FRAME = "entirely in frame, on a plain background.";

export const PROFILE: KleinProfile = {
  width: 768,
  height: 1024,
  square_side: 1024,
  square_kinds: ["crate"],
  steps: 4,
  style: "plain test style",
  edit_style: "Redraw this subject.",
  consistency: "Same subject, same design.",
  sides: {
    back: `Show this subject from behind, ${IN_FRAME}`,
    left: `Show the left side of this subject, so that it faces the left edge of the image, ${IN_FRAME}`,
    right: `Show the right side of this subject, so that it faces the right edge of the image, ${IN_FRAME}`,
    top: `Show this subject from above, ${IN_FRAME}`,
  },
  views_of_kind: { hero: ["back", "left", "right"], crate: ["back", "left", "right", "top"] },
  front_phrases: ["facing the viewer", "seen from the front"],
  facing_redraws: 2,
};
