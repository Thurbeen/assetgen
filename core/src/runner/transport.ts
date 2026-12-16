import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type Job, type JobResult, parseJobResult } from "../documents.ts";
import { readJson } from "../store.ts";
import type { Worker } from "./schema.ts";

export const JOB_FILE = "job.json";
export const RESULT_FILE = "result.json";
const WORKER_PID_FILE = "worker.pid";
const WORKER_LOG_FILE = "worker.log";
const ERROR_TAIL_CHARACTERS = 500;
const DEFAULT_POLL_MS = 1000;
const LEFT_WORKER_POLL_MS = 50;

const ZOMBIE = "Z";

export class JobFailure extends Error {}

export type JobRun = { dir: string; job: Job };

function startTimeOf(pid: number): string | undefined {
  try {
    const [state, ...rest] = (readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1) ?? "").split(" ");
    return state === ZOMBIE ? undefined : rest[18];
  } catch {
    return undefined;
  }
}

function leftWorkerStillRuns(dir: string): boolean {
  const pidFile = join(dir, WORKER_PID_FILE);
  if (!existsSync(pidFile)) return false;
  const [pid, startTime] = readFileSync(pidFile, "utf8").split(" ");
  return startTime !== undefined && startTimeOf(Number(pid)) === startTime;
}

export async function leftWorkerEnds(dir: string) {
  while (leftWorkerStillRuns(dir)) await sleep(LEFT_WORKER_POLL_MS);
}

function readResult(dir: string): JobResult | undefined {
  const path = join(dir, RESULT_FILE);
  return existsSync(path) ? parseJobResult(readJson(path), path) : undefined;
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
    child.on("spawn", () =>
      writeFileSync(join(dir, WORKER_PID_FILE), `${child.pid} ${startTimeOf(child.pid ?? 0) ?? ""}`),
    );
    child.on("exit", (code, signal) => resolve(signal ? `signal ${signal}` : `exit code ${code}`));
  });
}

async function runSubprocess(argv: string[], { dir }: JobRun): Promise<JobResult> {
  const ending = await spawnAndWait(argv, dir);
  const result = readResult(dir);
  if (result) return result;
  throw new JobFailure(`the worker ended with ${ending} and wrote no ${RESULT_FILE}: ${logTail(dir)}`);
}

type Answer = { status: number; body: string };

async function request(url: string, init?: RequestInit): Promise<Answer> {
  const because = (error: unknown) => {
    const cause = (error as Error).cause;
    return cause instanceof Error ? cause.message : (error as Error).message;
  };
  const response = await fetch(url, init).catch((error: unknown) => {
    throw new JobFailure(`cannot reach the worker at ${url}: ${because(error)}`);
  });
  const body = await response.text().catch((error: unknown) => {
    throw new JobFailure(`cannot read the answer of ${url}: ${because(error)}`);
  });
  return { status: response.status, body };
}

const jobsUrl = (url: string) => `${url.replace(/\/+$/, "")}/jobs`;

const tail = (text: string) => text.slice(-ERROR_TAIL_CHARACTERS);

async function pollHttp(
  url: string,
  pollMs: number,
  job: Job,
  unknownIsAnAnswer: boolean,
): Promise<JobResult | undefined> {
  const resultUrl = `${jobsUrl(url)}/${job.job_key}`;
  for (;;) {
    const polled = await request(resultUrl);
    if (polled.status === 404 && unknownIsAnAnswer) return undefined;
    if (polled.status === 200) {
      try {
        return parseJobResult(JSON.parse(polled.body), resultUrl);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw new JobFailure(`GET ${resultUrl} answered a body that is not JSON: ${tail(polled.body)}`);
      }
    }
    if (polled.status !== 202) throw new JobFailure(`GET ${resultUrl} answered ${polled.status}: ${tail(polled.body)}`);
    await sleep(pollMs);
  }
}

async function runHttp(url: string, pollMs: number, { job }: JobRun): Promise<JobResult> {
  const posted = await request(jobsUrl(url), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(job),
  });
  if (posted.status < 200 || posted.status > 299)
    throw new JobFailure(`POST ${jobsUrl(url)} answered ${posted.status}: ${tail(posted.body)}`);
  const result = await pollHttp(url, pollMs, job, false);
  if (!result) throw new JobFailure(`GET ${jobsUrl(url)}/${job.job_key} gave no result`);
  return result;
}

export function runOnWorker(worker: Worker, run: JobRun): Promise<JobResult> {
  const { transport } = worker;
  return transport.kind === "subprocess"
    ? runSubprocess(transport.argv, run)
    : runHttp(transport.url, transport.poll_ms ?? DEFAULT_POLL_MS, run);
}

export async function resultOfAnEarlierRun(worker: Worker, run: JobRun): Promise<JobResult | undefined> {
  const { transport } = worker;
  if (transport.kind === "http") {
    const known = await pollHttp(transport.url, transport.poll_ms ?? DEFAULT_POLL_MS, run.job, true);
    return known?.status === "ok" ? known : undefined;
  }
  await leftWorkerEnds(run.dir);
  return readResult(run.dir);
}
