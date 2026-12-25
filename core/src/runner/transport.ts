import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { setTimeout as sleep } from "node:timers/promises";
import { ContractError } from "../contract.ts";
import { type Job, type JobResult, parseJobResult } from "../documents.ts";
import { readJson } from "../store.ts";
import { IN_PROCESS_STAGES } from "../stages/index.ts";
import { envVar } from "../compat.ts";
import { own } from "./files.ts";
import type { Batch, Worker } from "./schema.ts";

export const JOB_FILE = "job.json";
export const RESULT_FILE = "result.json";
const WORKER_PID_FILE = "worker.pid";
const WORKER_LOG_FILE = "worker.log";
const ERROR_TAIL_CHARACTERS = 500;
export const DEFAULT_POLL_MS = 1000;
const LEFT_WORKER_POLL_MS = 50;

const ZOMBIE = "Z";

export class JobFailure extends Error {}
export class JobOverdue extends JobFailure {}

export type JobRun = {
  dir: string;
  job: Job;
  holdsGpu: boolean;
  workers: Batch["workers"];
  signal?: AbortSignal;
  longestSeconds?: number;
  sentOnlyHere?: boolean;
  cpuOnly?: boolean;
};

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

export function logTail(dir: string): string {
  const path = join(dir, WORKER_LOG_FILE);
  return existsSync(path) ? readFileSync(path, "utf8").trim().slice(-ERROR_TAIL_CHARACTERS) : "";
}

const WITHOUT_A_GPU = { CUDA_VISIBLE_DEVICES: "" };

export function spawnAndWait(
  argv: string[],
  { dir, signal, cpuOnly }: JobRun,
  settings: Record<string, string> = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const log = openSync(join(dir, WORKER_LOG_FILE), "w");
    const [command = "", ...rest] = argv;
    const child = spawn(command, rest, {
      cwd: dir,
      stdio: ["ignore", log, log],
      ...(signal ? { signal } : {}),
      env: { ...process.env, ...(cpuOnly ? WITHOUT_A_GPU : {}), ...settings },
    });
    closeSync(log);
    child.on("error", (error) => reject(new JobFailure(`cannot start ${command}: ${error.message}`)));
    child.on("spawn", () =>
      writeFileSync(join(dir, WORKER_PID_FILE), `${child.pid} ${startTimeOf(child.pid ?? 0) ?? ""}`),
    );
    child.on("exit", (code, signal) => resolve(signal ? `signal ${signal}` : `exit code ${code}`));
  });
}

async function runSubprocess(argv: string[], run: JobRun): Promise<JobResult> {
  const { dir } = run;
  const ending = await spawnAndWait([...argv, join(dir, JOB_FILE)], run);
  const result = readResult(dir);
  if (result) return result;
  throw new JobFailure(`the worker ended with ${ending} and wrote no ${RESULT_FILE}: ${logTail(dir)}`);
}

type Answer = { status: number; body: string };

const REQUEST_ATTEMPTS = 5;
const REQUEST_RETRY_PAUSE_MS = 200;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const SLOWEST_UPLOAD_BYTES_PER_MS = 100;

const requestTimeoutMs = () => Number(envVar(process.env, "REQUEST_TIMEOUT_MS")) || DEFAULT_REQUEST_TIMEOUT_MS;

const withinMs = (limitMs: number, signal?: AbortSignal) =>
  AbortSignal.any([AbortSignal.timeout(Math.ceil(limitMs)), ...(signal ? [signal] : [])]);

type Sending = Pick<JobRun, "signal" | "sentOnlyHere">;

type Asked = { signal?: AbortSignal | undefined; init?: RequestInit; arrived?: () => Promise<boolean> };

async function answerOf(url: string, { signal, init }: Asked): Promise<Answer> {
  const response = await fetch(url, { ...init, signal: withinMs(requestTimeoutMs(), signal) });
  return { status: response.status, body: await response.text() };
}

async function request(url: string, asked: Asked = {}): Promise<Answer> {
  const because = (error: unknown) => {
    const cause = (error as Error).cause;
    return cause instanceof Error ? cause.message : (error as Error).message;
  };
  for (let attempt = 1; ; attempt += 1) {
    try {
      if (attempt > 1 && (await asked.arrived?.())) return { status: 202, body: "" };
      return await answerOf(url, asked);
    } catch (error) {
      if (asked.signal?.aborted || attempt === REQUEST_ATTEMPTS)
        throw new JobFailure(`cannot reach the worker at ${url}: ${because(error)}`);
    }
    await sleep(REQUEST_RETRY_PAUSE_MS * attempt);
  }
}

const jobsUrl = (url: string) => `${url.replace(/\/+$/, "")}/jobs`;

const tail = (text: string) => text.slice(-ERROR_TAIL_CHARACTERS);

async function pollHttp(
  url: string,
  pollMs: number,
  job: Job,
  unknownIsAnAnswer: boolean,
  signal?: AbortSignal,
  longestSeconds = Number.POSITIVE_INFINITY,
): Promise<JobResult | undefined> {
  const overdueAt = Date.now() + longestSeconds * 1000;
  const resultUrl = `${jobsUrl(url)}/${job.job_key}`;
  for (;;) {
    if (signal?.aborted) throw new JobFailure(`the wait for ${resultUrl} was given up`);
    const polled = await request(resultUrl, { signal });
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
    if (Date.now() >= overdueAt) throw new JobOverdue(`the job did not end within ${longestSeconds} s`);
    await sleep(pollMs, undefined, signal ? { signal } : {}).catch(() => undefined);
  }
}

async function hasAnyOf(url: string, jobs: Job[], { signal, sentOnlyHere }: Sending = {}): Promise<boolean> {
  for (const job of jobs) {
    const { status } = await answerOf(`${jobsUrl(url)}/${job.job_key}`, { signal });
    if (status === 202 || (status === 200 && sentOnlyHere)) return true;
  }
  return false;
}

const postJson = async (url: string, body: unknown, arrived: () => Promise<boolean>, signal?: AbortSignal) => {
  const posted = await request(url, {
    signal,
    arrived,
    init: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
  });
  if (posted.status < 200 || posted.status > 299)
    throw new JobFailure(`POST ${url} answered ${posted.status}: ${tail(posted.body)}`);
};

const batchesUrl = (url: string) => `${url.replace(/\/+$/, "")}/batches`;

export async function resultOverHttp(
  url: string,
  pollMs: number,
  job: Job,
  { signal, longestSeconds }: Pick<JobRun, "signal" | "longestSeconds"> = {},
): Promise<JobResult> {
  const result = await pollHttp(url, pollMs, job, false, signal, longestSeconds);
  if (!result) throw new JobFailure(`GET ${jobsUrl(url)}/${job.job_key} gave no result`);
  return result;
}

function keepErrorAsLog(dir: string, error: unknown) {
  try {
    writeFileSync(join(dir, WORKER_LOG_FILE), error instanceof Error ? (error.stack ?? error.message) : String(error));
  } catch {
    return;
  }
}

async function runInProcess(name: string, run: JobRun): Promise<JobResult> {
  const stage = own(IN_PROCESS_STAGES, name);
  if (!stage) throw new JobFailure(`the core has no in-process stage ${name}`);
  const result = await stage(run).catch((error: unknown) => {
    keepErrorAsLog(run.dir, error);
    if (error instanceof JobFailure || error instanceof ContractError) throw error;
    throw new JobFailure(
      `the in-process stage ${name} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
  return parseJobResult(result, `the result of the in-process stage ${name}`);
}

const OWN_PROCESSES_TIMEOUT_MS = 5000;

export async function gpuProcessesOf(worker: Worker): Promise<number[]> {
  if (worker.transport.kind !== "http") return [];
  try {
    const answered = await fetch(`${worker.transport.url.replace(/\/+$/, "")}/gpu`, {
      signal: AbortSignal.timeout(OWN_PROCESSES_TIMEOUT_MS),
    });
    const body: unknown = answered.ok ? await answered.json() : {};
    const pids: unknown = typeof body === "object" && body !== null ? (body as { pids?: unknown }).pids : undefined;
    return Array.isArray(pids) ? pids.filter((pid): pid is number => Number.isInteger(pid)) : [];
  } catch {
    return [];
  }
}

export const jobsSentTogether = (worker: Worker): number =>
  worker.transport.kind === "http" ? (worker.transport.batch ?? 1) : 1;

export async function sendTogether(url: string, jobs: Job[]): Promise<void> {
  await postJson(batchesUrl(url), { jobs }, () => hasAnyOf(url, jobs));
}

export function runOnWorker(worker: Worker, run: JobRun, alreadySent = false): Promise<JobResult> {
  const { transport } = worker;
  if (transport.kind === "in-process") return runInProcess(transport.stage, run);
  if (transport.kind === "subprocess") return runSubprocess(transport.argv, run);
  const sent = alreadySent
    ? Promise.resolve()
    : postJson(jobsUrl(transport.url), run.job, () => hasAnyOf(transport.url, [run.job], run), run.signal);
  return sent.then(() => resultOverHttp(transport.url, transport.poll_ms ?? DEFAULT_POLL_MS, run.job, run));
}

export const TRANSFER_ATTEMPTS = 3;
const PROGRESS_FILE = "progress.json";

export type Transferred = { files: number; bytes: number; retries: number };

type Fetched = { sha256: string; bytes: number } | { problem: string };

function hashing(onChunk: () => void): {
  hash: ReturnType<typeof createHash>;
  counted: { bytes: number };
  through: Transform;
} {
  const hash = createHash("sha256");
  const counted = { bytes: 0 };
  const through = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      onChunk();
      hash.update(chunk);
      counted.bytes += chunk.length;
      done(null, chunk);
    },
  });
  return { hash, counted, through };
}

async function fetchOutput(
  url: string,
  jobKey: string,
  file: string,
  part: string,
  signal?: AbortSignal,
): Promise<Fetched> {
  const silent = new AbortController();
  const silence = setTimeout(() => silent.abort(new Error("the worker went silent")), requestTimeoutMs());
  try {
    const response = await fetch(`${jobsUrl(url)}/${jobKey}/outputs/${encodedPath(file)}`, {
      signal: AbortSignal.any([silent.signal, ...(signal ? [signal] : [])]),
    });
    if (!response.ok || !response.body) return { problem: `the worker answered ${response.status}` };
    const { hash, counted, through } = hashing(() => silence.refresh());
    await pipeline(Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>), through, createWriteStream(part));
    return { sha256: hash.digest("hex"), bytes: counted.bytes };
  } catch (error) {
    if (signal?.aborted) throw new JobFailure(`the transfer of the output ${file} was given up`);
    return { problem: `the transfer broke: ${(error as Error).message}` };
  } finally {
    clearTimeout(silence);
  }
}

function showTransfer(dir: string, message: string, done: number, total: number, unit: "inputs" | "outputs") {
  writeFileSync(join(dir, PROGRESS_FILE), JSON.stringify({ step: done, total, unit, message }));
}

export async function transferOutputs(
  url: string,
  run: JobRun,
  result: JobResult,
  retryPauseMs: number,
  transferred: Transferred,
): Promise<void> {
  if (result.status !== "ok") return;
  const outputs = Object.entries(result.outputs);
  for (const [index, [file, sha256]] of outputs.entries()) {
    showTransfer(run.dir, `bringing ${file} back from the instance`, index, outputs.length, "outputs");
    const target = join(run.dir, run.job.output_dir, file);
    const part = `${target}.part`;
    mkdirSync(dirname(target), { recursive: true });
    for (let attempt = 1; ; attempt += 1) {
      const fetched = await fetchOutput(url, run.job.job_key, file, part, run.signal).catch((error: unknown) => {
        rmSync(part, { force: true });
        throw error;
      });
      const problem =
        "problem" in fetched
          ? fetched.problem
          : fetched.sha256 === sha256
            ? undefined
            : `its sha256 was ${fetched.sha256}`;
      if (problem === undefined && "bytes" in fetched) {
        renameSync(part, target);
        transferred.files += 1;
        transferred.bytes += fetched.bytes;
        break;
      }
      rmSync(part, { force: true });
      if (attempt === TRANSFER_ATTEMPTS)
        throw new JobFailure(
          `the output ${file} did not come back whole from the instance after ${TRANSFER_ATTEMPTS} transfers: ${problem}`,
        );
      transferred.retries += 1;
      await sleep(retryPauseMs * attempt, undefined, run.signal ? { signal: run.signal } : {}).catch(() => undefined);
    }
  }
}

const encodedPath = (file: string) => file.split("/").map(encodeURIComponent).join("/");

async function sendInput(
  url: string,
  jobKey: string,
  name: string,
  from: string,
  signal?: AbortSignal,
): Promise<Fetched> {
  try {
    const body = readFileSync(from);
    const response = await fetch(`${jobsUrl(url)}/${jobKey}/inputs/${encodedPath(name)}`, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body,
      signal: withinMs(requestTimeoutMs() + body.length / SLOWEST_UPLOAD_BYTES_PER_MS, signal),
    });
    const answered = await response.text();
    if (!response.ok) return { problem: `the worker answered ${response.status}: ${tail(answered)}` };
    const kept = JSON.parse(answered) as { sha256?: unknown; bytes?: unknown };
    if (typeof kept.sha256 !== "string" || typeof kept.bytes !== "number")
      return { problem: `the worker answered a body with no sha256 and bytes: ${tail(answered)}` };
    return { sha256: kept.sha256, bytes: kept.bytes };
  } catch (error) {
    if (signal?.aborted) throw new JobFailure(`the transfer of the input ${name} was given up`);
    return { problem: `the transfer broke: ${(error as Error).message}` };
  }
}

export async function transferInputs(
  url: string,
  run: JobRun,
  retryPauseMs: number,
  transferred: Transferred,
): Promise<void> {
  const inputs = Object.entries(run.job.inputs);
  for (const [index, [name, { path, sha256 }]] of inputs.entries()) {
    showTransfer(run.dir, `sending ${name} to the instance`, index, inputs.length, "inputs");
    for (let attempt = 1; ; attempt += 1) {
      const sent = await sendInput(url, run.job.job_key, name, join(run.dir, path), run.signal);
      const problem =
        "problem" in sent ? sent.problem : sent.sha256 === sha256 ? undefined : `it arrived as ${sent.sha256}`;
      if (problem === undefined && "bytes" in sent) {
        transferred.files += 1;
        transferred.bytes += sent.bytes;
        break;
      }
      if (attempt === TRANSFER_ATTEMPTS)
        throw new JobFailure(
          `the input ${name} did not reach the instance whole after ${TRANSFER_ATTEMPTS} transfers: ${problem}`,
        );
      transferred.retries += 1;
      await sleep(retryPauseMs * attempt, undefined, run.signal ? { signal: run.signal } : {}).catch(() => undefined);
    }
  }
}

export async function resultOfAnEarlierRun(worker: Worker, run: JobRun): Promise<JobResult | undefined> {
  const { transport } = worker;
  if (transport.kind === "http") {
    const known = await pollHttp(transport.url, transport.poll_ms ?? DEFAULT_POLL_MS, run.job, true);
    return known?.status === "ok" ? known : undefined;
  }
  if (transport.kind === "in-process") return undefined;
  await leftWorkerEnds(run.dir);
  return readResult(run.dir);
}
