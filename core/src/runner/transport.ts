import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type Job, type JobResult, parseJobResult } from "../documents.ts";
import type { Worker } from "./schema.ts";

export const JOB_FILE = "job.json";
export const RESULT_FILE = "result.json";
const WORKER_PID_FILE = "worker.pid";
const WORKER_LOG_FILE = "worker.log";
const ERROR_TAIL_CHARACTERS = 500;
const DEFAULT_POLL_MS = 1000;
const ORPHAN_POLL_MS = 50;

export class JobFailure extends Error {}

export type JobRun = { dir: string; job: Job; resumed: boolean };

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function workerOfAKilledRunnerEnds(dir: string) {
  const pidFile = join(dir, WORKER_PID_FILE);
  if (!existsSync(pidFile)) return;
  const pid = Number(readFileSync(pidFile, "utf8"));
  while (Number.isInteger(pid) && pid > 0 && isAlive(pid)) await sleep(ORPHAN_POLL_MS);
}

function readResult(dir: string): JobResult | undefined {
  const path = join(dir, RESULT_FILE);
  return existsSync(path) ? parseJobResult(JSON.parse(readFileSync(path, "utf8")), path) : undefined;
}

function logTail(dir: string): string {
  const path = join(dir, WORKER_LOG_FILE);
  return existsSync(path) ? readFileSync(path, "utf8").trim().slice(-ERROR_TAIL_CHARACTERS) : "";
}

function spawnAndWait(argv: string[], dir: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const log = openSync(join(dir, WORKER_LOG_FILE), "w");
    const [command = "", ...rest] = argv;
    const child = spawn(command, [...rest, join(dir, JOB_FILE)], { cwd: dir, stdio: ["ignore", log, log] });
    closeSync(log);
    child.on("error", (error) => reject(new JobFailure(`cannot start the worker ${command}: ${error.message}`)));
    child.on("spawn", () => writeFileSync(join(dir, WORKER_PID_FILE), String(child.pid)));
    child.on("exit", (code, signal) => resolve(signal ? `signal ${signal}` : `exit code ${code}`));
  });
}

async function runSubprocess(argv: string[], { dir, resumed }: JobRun): Promise<JobResult> {
  if (resumed) {
    await workerOfAKilledRunnerEnds(dir);
    const left = readResult(dir);
    if (left) return left;
  }
  const ending = await spawnAndWait(argv, dir);
  const result = readResult(dir);
  if (result) return result;
  throw new JobFailure(`the worker ended with ${ending} and wrote no ${RESULT_FILE}: ${logTail(dir)}`);
}

async function request(url: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (error) {
    const cause = (error as Error).cause;
    throw new JobFailure(`cannot reach the worker at ${url}: ${cause instanceof Error ? cause.message : (error as Error).message}`);
  }
}

async function runHttp(url: string, pollMs: number, { job, resumed }: JobRun): Promise<JobResult> {
  const base = url.replace(/\/+$/, "");
  const resultUrl = `${base}/jobs/${job.job_key}`;
  const known = resumed && (await request(resultUrl)).status !== 404;
  if (!known) {
    const posted = await request(`${base}/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(job) });
    if (!posted.ok) throw new JobFailure(`POST ${base}/jobs answered ${posted.status}: ${(await posted.text()).slice(-ERROR_TAIL_CHARACTERS)}`);
  }
  for (;;) {
    const polled = await request(resultUrl);
    if (polled.status === 200) return parseJobResult(await polled.json(), resultUrl);
    if (polled.status !== 202) throw new JobFailure(`GET ${resultUrl} answered ${polled.status}: ${(await polled.text()).slice(-ERROR_TAIL_CHARACTERS)}`);
    await sleep(pollMs);
  }
}

export function runOnWorker(worker: Worker, run: JobRun): Promise<JobResult> {
  const { transport } = worker;
  return transport.kind === "subprocess" ? runSubprocess(transport.argv, run) : runHttp(transport.url, transport.poll_ms ?? DEFAULT_POLL_MS, run);
}
