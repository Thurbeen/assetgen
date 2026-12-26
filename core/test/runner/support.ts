import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { useBulkRoot } from "../../src/bulk.ts";
import { readQueue } from "../../src/runner/queue.ts";
import type { Batch, QueueEntry, RunnerEvent } from "../../src/runner/schema.ts";
import { rentsAMachine } from "../../src/runner/which-batches.ts";
import type { StageRecord } from "../../src/documents.ts";
import type { GpuProbe } from "../../src/runner/gpu.ts";

export const CLI = join(import.meta.dirname, "..", "..", "src", "cli.ts");
const FAKE_WORKER = join(import.meta.dirname, "fake-worker.ts");

export const CARD = { name: "NVIDIA GeForce RTX 3070", memory_mib: 8192 };

const SIGNAL_EXIT = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;
const STOP_PASSES = 5;
const tempDirs: string[] = [];

function processesIn(dirs: string[]): number[] {
  const inside = (text: string) =>
    dirs.some((dir) => `${text}\0`.includes(`${dir}/`) || `${text}\0`.includes(`${dir}\0`));
  return readdirSync("/proc")
    .filter((entry) => /^\d+$/.test(entry) && Number(entry) !== process.pid)
    .filter((pid) => {
      try {
        const cwd = readlinkSync(`/proc/${pid}/cwd`);
        return inside(cwd) || inside(readFileSync(`/proc/${pid}/cmdline`, "utf8"));
      } catch {
        return false;
      }
    })
    .map(Number);
}

function stopProcessesAndRemove(dirs: string[]) {
  for (let pass = 0; pass < STOP_PASSES; pass++) {
    const left = processesIn(dirs);
    if (left.length === 0) break;
    for (const pid of left) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  }
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
}

process.on("exit", () => stopProcessesAndRemove(tempDirs));
for (const [signal, code] of Object.entries(SIGNAL_EXIT)) process.once(signal, () => process.exit(code));

export function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `thurcast-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

export type World = { store: string; workerLog: string; fleetLog: string; gpuUsers: string; env: NodeJS.ProcessEnv };

function executable(path: string, script: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, script);
  chmodSync(path, 0o755);
}

export function makeWorld(options: { fleet?: boolean; gpuLock?: string; initialised?: boolean } = {}): World {
  const root = tempDir("runner");
  const bin = join(root, "bin");
  const world = {
    store: join(root, "store"),
    workerLog: join(root, "worker.log"),
    fleetLog: join(root, "fleet.log"),
    gpuUsers: join(root, "gpu-users.csv"),
  };
  mkdirSync(world.store);
  useBulkRoot(world.store, undefined);
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, "node"));
  if (options.initialised ?? true) {
    mkdirSync(join(world.store, "_pipeline"));
    writeFileSync(join(world.store, "_pipeline", "store.json"), JSON.stringify({ version: 2 }));
  }
  if (options.fleet ?? true)
    executable(
      join(bin, "fleet"),
      `#!/bin/sh\nfor a; do printf '%s\\t' "$a"; done >> "${world.fleetLog}"\necho >> "${world.fleetLog}"\n`,
    );
  const printUsers = `[ -f "${world.gpuUsers}" ] && while IFS= read -r line; do echo "$line"; done < "${world.gpuUsers}"`;
  executable(
    join(bin, "nvidia-smi"),
    `#!/bin/sh\ncase "$*" in *compute-apps*) ${printUsers};; *memory.total,name*) echo "${CARD.memory_mib}, ${CARD.name}";; *) echo ${CARD.memory_mib};; esac\nexit 0\n`,
  );
  const env = {
    PATH: bin,
    HOME: root,
    THURCAST_GPU_LOCK: options.gpuLock ?? `thurcast-test-gpu-${process.pid}-${Math.random().toString(36).slice(2)}`,
    THURCAST_COMMIT: "testcommit",
  };
  return { ...world, env };
}

export const fakeWorker = (world: World, minVramMib = 0) => ({
  transport: { kind: "subprocess" as const, argv: [process.execPath, FAKE_WORKER, world.workerLog] },
  tool: { name: "fake", version: "1.0.0" },
  image: null,
  variants: { default: { min_vram_mib: minVramMib } },
});

type StageOptions = Partial<Batch["stages"][number]>;

export const stage = (name: string, more: StageOptions = {}): Batch["stages"][number] => ({
  stage: name,
  worker: "fake",
  needs: [],
  params: {},
  gate: "checks",
  placement: "local",
  ...more,
});

export function batch(
  world: World,
  name: string,
  assets: (string | Batch["assets"][number])[],
  stages: Batch["stages"],
  more: Partial<Batch> = {},
): Batch {
  return {
    version: 2,
    name,
    project: "Fixture",
    round: "r1",
    workers: { fake: fakeWorker(world) },
    stages,
    assets: assets.map((asset) => (typeof asset === "string" ? { id: asset, kind: "prop", params: {} } : asset)),
    ...more,
  };
}

const picksBatches = (args: string[]) => args.some((arg) => ["--batch", "--all", "--dry-run"].includes(arg));

export function batchesToRun(store: string): { all: true } | { batch: string } {
  let queue: QueueEntry[];
  try {
    queue = readQueue(store);
  } catch {
    return { all: true };
  }
  if (!queue.some(({ batch }) => rentsAMachine(batch))) return { all: true };
  const notStopped = queue.filter(({ state }) => state !== "stopped");
  const open = notStopped.filter(({ state }) => state !== "done");
  const [only, ...others] = [open, notStopped, queue].find((entries) => entries.length > 0) ?? [];
  if (!only || others.length)
    throw new Error("several batches wait and one of them rents: name the batch this test runs");
  return { batch: only.batch.name };
}

function withItsBatches(world: World, args: string[]): string[] {
  if (args[0] !== "run" || picksBatches(args)) return args;
  const chosen = batchesToRun(world.store);
  return ["run", ...("all" in chosen ? ["--all"] : ["--batch", chosen.batch]), ...args.slice(1)];
}

export type CliResult = { code: number | null; stdout: string; stderr: string };

export function cli(world: World, ...args: string[]): CliResult {
  const done = spawnSync(process.execPath, [CLI, ...withItsBatches(world, args), "--store", world.store], {
    env: world.env,
    encoding: "utf8",
    timeout: 300_000,
  });
  return { code: done.status, stdout: done.stdout, stderr: done.stderr };
}

export function cliJson<Report>(
  world: World,
  ...args: string[]
): { code: number | null; report: Report; stderr: string } {
  const done = cli(world, ...args, "--json");
  try {
    return { code: done.code, report: JSON.parse(done.stdout) as Report, stderr: done.stderr };
  } catch {
    throw new Error(`not JSON (exit ${done.code}): ${done.stdout}\n${done.stderr}`);
  }
}

export function cliStart(world: World, ...args: string[]) {
  return cliStartWith(world, {}, ...args);
}

export function cliStartWith(world: World, env: NodeJS.ProcessEnv, ...args: string[]) {
  const child = spawn(process.execPath, [CLI, ...withItsBatches(world, args), "--store", world.store], {
    env: { ...world.env, ...env },
    stdio: "ignore",
  });
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  child.unref();
  return {
    child,
    get exited() {
      child.ref();
      return exited;
    },
  };
}

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export async function leaveARunningJob(world: World) {
  const before = started(world).length;
  const runner = cliStart(world, "run");
  await until(() => started(world).length === before + 1, "the job to start");
  runner.child.kill("SIGKILL");
  await runner.exited;
  const worker = workerNotes(world).at(-1)?.pid ?? 0;
  process.kill(worker, "SIGKILL");
  await until(() => !isAlive(worker), "the worker to die");
}

export function addBatch(world: World, spec: Batch): CliResult {
  const file = join(tempDir("batch"), `${spec.name}.json`);
  writeFileSync(file, JSON.stringify(spec));
  return cli(world, "queue", "add", file);
}

export type WorkerNote = {
  event: "start" | "end";
  job_key: string;
  asset: string;
  stage: string;
  at: number;
  pid: number;
};

export function workerNotes(world: World | string): WorkerNote[] {
  const log = typeof world === "string" ? world : world.workerLog;
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as WorkerNote);
}

export const started = (world: World) =>
  workerNotes(world)
    .filter((n) => n.event === "start")
    .map((n) => `${n.asset}/${n.stage}`);

export async function until(
  condition: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs = 15000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export function readManifestJson(
  world: World,
  asset: string,
): {
  rounds: Record<
    string,
    {
      redo_of?: string;
      comment?: string;
      stages: Record<
        string,
        {
          state: string;
          job_key: string;
          error?: string;
          stop?: { reason: string; at: string };
          metrics?: Record<string, unknown>;
          inputs: Record<string, string>;
          outputs: Record<string, string>;
          provenance: Record<string, unknown>;
          params: Record<string, unknown>;
          run?: StageRecord["run"];
        }
      >;
    }
  >;
} {
  return JSON.parse(readFileSync(join(world.store, asset, "manifest.json"), "utf8"));
}

export function review(
  world: World,
  entries: {
    asset: string;
    round?: string;
    stage: string;
    decision: "approved" | "redo" | "qa-passed";
    outputs: Record<string, string>;
    comment?: string;
  }[],
) {
  const path = join(world.store, "_pipeline", "reviews.json");
  const before = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as { entries: object[] }).entries : [];
  const added = entries.map((entry) => ({
    round: "r1",
    comment: "",
    by: "owner",
    at: new Date().toISOString(),
    ...entry,
  }));
  writeFileSync(path, JSON.stringify({ version: 2, entries: [...before, ...added] }));
}

export function askForARedo(world: World): void {
  addBatch(world, batch(world, "a-first", ["anvil"], [stage("concept")]));
  cli(world, "run");
  const outputs = readManifestJson(world, "anvil").rounds.r1?.stages.concept?.outputs ?? {};
  review(world, [{ asset: "anvil", stage: "concept", decision: "redo", outputs, comment: "too dark" }]);
}

export function redoAnsweredByAnotherBatch(world: World): void {
  askForARedo(world);
  const first = join(world.store, "_pipeline", "queue", "a-first.json");
  const aside = join(world.store, "a-first.json");
  renameSync(first, aside);
  addBatch(world, batch(world, "b-second", ["anvil"], [stage("concept", { params: { prompt: "brighter" } })]));
  cli(world, "run");
  renameSync(aside, first);
}

export const idleGpu: GpuProbe = async () => ({ total_vram_mib: 8192, users: [] });

export function capture(): { events: RunnerEvent[]; publish: (event: RunnerEvent) => Promise<void> } {
  const events: RunnerEvent[] = [];
  return { events, publish: async (event) => void events.push(event) };
}
