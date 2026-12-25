import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { readQueue, writeEntry } from "../src/runner/queue.ts";
import type { Batch } from "../src/runner/schema.ts";
import { flatPng } from "../test/references/pictures.ts";
import { enabled, startProvider, writeSettings } from "../test/rental/support.ts";
import { cliJson, makeWorld, readManifestJson, tempDir, type World } from "../test/runner/support.ts";

const WORKER_DIR = join(import.meta.dirname, "..", "..", "workers", "dense");
const PYTHON = process.env.THURCAST_DENSE_PYTHON ?? join(WORKER_DIR, ".venv", "bin", "python");
const LISTENING = /listening on http:\S+:(\d+)/;
const REVISION = "0123456789abcdef0123456789abcdef01234567";
const PROJECT = {
  name: "Fixture",
  canvas: { width: 768, height: 1024, square_side: 1024, steps: 4 },
  style: { concept: "plain test style", edit: "Redraw this subject." },
  framing: "Entirely in frame, on a plain background.",
  consistency: "Same subject, same design.",
  front_phrases: ["facing the viewer"],
  facing_redraws: 2,
  pose: { humanoid: "A" },
  kinds: { prop: { body: "object", views: ["back"] } },
};

export const A40 = "NVIDIA A40";

export type StandIn = { process: ChildProcess; port: number; jobsDir: string };

export async function startStandIn(t: TestContext, ...options: string[]): Promise<StandIn> {
  if (!existsSync(PYTHON))
    throw new Error(`${PYTHON} is not there: run uv sync --locked in workers/dense, or set THURCAST_DENSE_PYTHON`);
  const jobsDir = tempDir("thurcast-dense-");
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
      "0.05",
      ...options,
    ],
    { stdio: ["ignore", "pipe", "pipe"], detached: true },
  );
  t.after(() => endGroup(child));
  let said = "";
  const port = await new Promise<number>((resolve, reject) => {
    child.stdout.on("data", (chunk) => {
      said += chunk;
      const listening = LISTENING.exec(said);
      if (listening?.[1]) resolve(Number(listening[1]));
    });
    child.stderr.on("data", (chunk) => (said += chunk));
    child.on("exit", (code) => reject(new Error(`the dense worker ended with exit code ${code}: ${said}`)));
  });
  return { process: child, port, jobsDir };
}

export function endGroup(child: ChildProcess) {
  try {
    process.kill(-(child.pid ?? 0), "SIGKILL");
  } catch {
    return;
  }
}

export async function denseWorld(
  t: TestContext,
  {
    pictures = 1,
    seeds = "1",
    models = "trellis-2,direct3d-v3",
    price = 0.59,
    standIn = [] as string[],
    project = {},
  } = {},
) {
  const world = makeWorld();
  world.env.RUNPOD_API_KEY = "test-key";
  const home = world.env.HOME ?? "";
  const rows = await Promise.all(
    Array.from({ length: pictures }, async (_, index) => {
      const picture = `lantern-${index}.png`;
      writeFileSync(join(home, picture), await flatPng(`#${index + 1}05080`));
      return { id: `lantern-${index}`, kind: "prop", picture };
    }),
  );
  writeFileSync(join(home, "project.json"), JSON.stringify({ ...PROJECT, ...project }));
  writeFileSync(join(home, "pictures.json"), JSON.stringify({ pictures: rows }));
  const worker = await startStandIn(t, ...standIn);
  const provider = await startProvider(t, {
    prices: { [A40]: { secure: price, community: price } },
    worker_port: worker.port,
  });
  writeSettings(world, enabled(provider, { agentCap: 1e9 }));
  const queued = cliJson<{ added: string }>(
    world,
    "dense",
    "queue",
    "--project",
    join(home, "project.json"),
    "--list",
    join(home, "pictures.json"),
    "--revision",
    REVISION,
    "--seeds",
    seeds,
    "--models",
    models,
    "--hold",
  );
  assert.equal(queued.code, 0, queued.stderr);
  changeRental(world, { poll_ms: 20 });
  return { world, worker, provider };
}

export function changeRental(world: World, change: Partial<NonNullable<Batch["workers"][string]["rental"]>>) {
  const [entry] = readQueue(world.store);
  assert.ok(entry?.batch.workers.dense?.rental);
  Object.assign(entry.batch.workers.dense.rental, change);
  writeEntry(world.store, entry);
}

export const recordOf = (world: World, asset: string, stage: string) =>
  existsSync(join(world.store, asset, "manifest.json"))
    ? readManifestJson(world, asset).rounds["dense-1"]?.stages[stage]
    : undefined;

export const outputOf = (world: World, asset: string, stage: string, file: string) =>
  join(world.store, asset, stage, "dense-1", file);

export const measurementOf = (world: World, asset: string, stage: string) =>
  JSON.parse(readFileSync(outputOf(world, asset, stage, "measurement.json"), "utf8"));
