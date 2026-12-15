import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { ContractError } from "../contract.ts";
import { type Job, type JobResult, type Manifest, parseJob, parseManifestV2, type StageRecord } from "../documents.ts";
import { sha256OfFile } from "../verify.ts";
import type { Publisher } from "./events.ts";
import { copyFileAtomic, writeJsonAtomic } from "./files.ts";
import { busyUsers, type GpuProbe } from "./gpu.ts";
import { lock, type Lock, tryLock } from "./lock.ts";
import { applyReviews, loadManifests, type Manifests, nextJob, planBatch, readReviews, type Reviewed, type StagePlan, type Todo } from "./plan.ts";
import { assertRunnerStore, batchProblems, PIPELINE, readQueue, Refusal, RENTALS_DISABLED, writeEntry } from "./queue.ts";
import type { BatchState, QueueEntry, RunnerEvent, Worker } from "./schema.ts";
import { JOB_FILE, JobFailure, runOnWorker } from "./transport.ts";

export type RunOptions = {
  store: string;
  publish: Publisher;
  gpu: GpuProbe;
  gpuLock: string;
  commit: string;
  only?: string;
  warn?: (message: string) => void;
};

export type RunReport = {
  ok: boolean;
  ran: number;
  skipped: number;
  failed: { batch: string; asset: string; stage: string; error: string }[];
  waiting: { batch: string; asset: string; stage: string; reason: string }[];
  refused: { batch: string; reason: string }[];
  batches: { name: string; state: BatchState }[];
};

type PlannedJob = StagePlan & Todo;

type Outcome = { state: "checked" } | { state: "failed"; error: string } | { state: "held"; reason: string };

const DEFAULT_VARIANT = "default";
const OUTPUT_DIR = "out";
const INPUT_DIR = "inputs";

const jobDir = (store: string, key: string) => join(store, PIPELINE, "jobs", key);

function saveManifest(store: string, manifest: Manifest) {
  const path = join(store, manifest.id, "manifest.json");
  writeJsonAtomic(path, parseManifestV2(manifest, path));
}

function variantOf(worker: Worker, job: PlannedJob): { name: string; min_vram_mib: number } {
  const asked = job.identity.params["variant"];
  const name = typeof asked === "string" ? asked : DEFAULT_VARIANT;
  const variant = worker.variants[name];
  if (!variant) throw new JobFailure(`the worker ${job.identity.tool.name} declares no variant ${name}; it has ${Object.keys(worker.variants).join(", ") || "none"}`);
  return { name, ...variant };
}

function stageInputs(store: string, job: PlannedJob, dir: string) {
  for (const input of job.inputs) {
    const from = join(store, job.asset, input.file);
    const actual = existsSync(from) ? createHash("sha256").update(readFileSync(from)).digest("hex") : "missing";
    if (actual !== input.sha256) throw new JobFailure(`the input ${input.file} is not the file its manifest names: it is ${actual}, the manifest says ${input.sha256}`);
    mkdirSync(dirname(join(dir, INPUT_DIR, input.name)), { recursive: true });
    copyFileSync(from, join(dir, INPUT_DIR, input.name));
  }
}

function prepare(store: string, job: PlannedJob, worker: Worker, commit: string): { dir: string; job: Job; resumed: boolean } {
  const dir = jobDir(store, job.key);
  const path = join(dir, JOB_FILE);
  if (existsSync(path)) return { dir, job: parseJob(JSON.parse(readFileSync(path, "utf8")), path), resumed: true };
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, OUTPUT_DIR), { recursive: true });
  stageInputs(store, job, dir);
  const document: Job = {
    version: 2,
    job_key: job.key,
    asset: job.asset,
    round: job.round,
    stage: job.stage,
    inputs: Object.fromEntries(job.inputs.map((input) => [input.name, { path: `${INPUT_DIR}/${input.name}`, sha256: input.sha256 }])),
    params: job.identity.params,
    tool: job.identity.tool,
    image: worker.image,
    assetgen_commit: commit,
    output_dir: OUTPUT_DIR,
  };
  writeJsonAtomic(path, parseJob(document, path));
  return { dir, job: document, resumed: false };
}

async function adoptOutputs(store: string, dir: string, job: Job, result: JobResult): Promise<Record<string, string>> {
  const adopted: Record<string, string> = {};
  for (const [file, named] of Object.entries(result.outputs)) {
    const written = join(dir, job.output_dir, file);
    const actual = existsSync(written) ? await sha256OfFile(written) : "missing";
    if (actual !== named) throw new JobFailure(`the output ${file} is not the file the result names: it is ${actual}, the result says ${named}`);
  }
  for (const [file, sha256] of Object.entries(result.outputs)) {
    const path = `${job.stage}/${job.round}/${file}`;
    copyFileAtomic(join(dir, job.output_dir, file), join(store, job.asset, path));
    adopted[path] = sha256;
  }
  return adopted;
}

function removeJobFoldersNotIn(store: string, plans: StagePlan[]) {
  const toRun = new Set(plans.flatMap((plan) => (plan.kind === "runnable" ? [plan.key] : [])));
  const jobs = join(store, PIPELINE, "jobs");
  if (!existsSync(jobs)) return;
  for (const key of readdirSync(jobs)) if (!toRun.has(key)) rmSync(join(jobs, key), { recursive: true, force: true });
}

export async function runQueue(options: RunOptions): Promise<RunReport> {
  const { store, gpu, commit } = options;
  const warn = options.warn ?? (() => {});
  assertRunnerStore(store);
  const holder = `runner pid ${process.pid}`;
  const storeLock = await tryLock(`assetgen-runner-${createHash("sha256").update(realpathSync(store)).digest("hex")}`, holder);
  if ("heldBy" in storeLock) throw new Refusal(`another runner is working on ${store} (${storeLock.heldBy}); wait for it to end`);

  let publishingFailed = false;
  const publish = async (event: RunnerEvent) => {
    try {
      await options.publish(event);
    } catch (error) {
      if (!publishingFailed) warn(`events are not published: ${(error as Error).message}`);
      publishingFailed = true;
    }
  };

  const report: RunReport = { ok: true, ran: 0, skipped: 0, failed: [], waiting: [], refused: [], batches: [] };
  const entries = readQueue(store).filter((entry) => options.only === undefined || entry.batch.name === options.only);
  if (options.only !== undefined && entries.length === 0) throw new Refusal(`no batch named ${options.only} is in the queue`);
  const attempted = new Set<string>();
  const held = new Map<string, string>();
  const ranIn = new Map<string, { ran: number; failed: number; touched: boolean }>();
  const countsOf = (batch: string) => ranIn.get(batch) ?? ranIn.set(batch, { ran: 0, failed: 0, touched: false }).get(batch)!;

  const setState = (entry: QueueEntry, state: BatchState, refusal?: string): boolean => {
    if (entry.state === state && entry.refusal === refusal) return false;
    entry.state = state;
    if (refusal === undefined) delete entry.refusal;
    else entry.refusal = refusal;
    writeEntry(store, entry);
    return true;
  };

  const batchEvent = (entry: QueueEntry, what: string, data: object): RunnerEvent => {
    const name = entry.batch.name;
    return { type: `assetgen.batch.${what}`, subject: name, key: `${name}/${what}/${new Date().toISOString()}`, correlation: name, data: { batch: name, ...data } };
  };

  const runnable: QueueEntry[] = [];
  for (const entry of entries) {
    const problems = batchProblems(entry.batch);
    if (problems.length === 0) {
      runnable.push(entry);
      continue;
    }
    const reason = problems.join("; ");
    report.refused.push({ batch: entry.batch.name, reason });
    if (setState(entry, "refused", reason)) await publish(batchEvent(entry, "refused", { state: "refused", reason }));
  }

  let manifests: Manifests = new Map();
  let reviewed: Reviewed = { changed: new Set(), decisions: new Map() };

  const record = (job: PlannedJob, round: string, more: Partial<StageRecord> & { state: StageRecord["state"] }) => {
    const manifest = manifests.get(job.asset) ?? { version: 2 as const, project: job.batch.project, id: job.asset, kind: job.batch.assets.find((asset) => asset.id === job.asset)?.kind ?? "", rounds: {} };
    manifests.set(job.asset, manifest);
    const stages = (manifest.rounds[round] ??= { created_at: new Date().toISOString(), ...(job.redo ? { redo_of: job.redo.of, comment: job.redo.comment } : {}), stages: {} }).stages;
    const seed = job.identity.params["seed"];
    stages[job.stage] = {
      job_key: job.key,
      inputs: job.identity.inputs,
      params: job.identity.params,
      tool: job.identity.tool,
      image: job.identity.image,
      outputs: {},
      metrics: {},
      provenance: { model_revision: null, tool_versions: {}, seed: typeof seed === "number" && Number.isInteger(seed) ? seed : null, assetgen_commit: commit },
      ...more,
    };
    saveManifest(store, manifest);
  };

  const stageEvent = (job: PlannedJob, round: string, state: string, more: object = {}): RunnerEvent => ({
    type: `assetgen.stage.${state}`,
    subject: `${job.asset}/${job.stage}`,
    key: `${job.batch.name}/${job.key}/${state}/${attempted.size}`,
    correlation: job.batch.name,
    data: { batch: job.batch.name, asset: job.asset, stage: job.stage, round, job_key: job.key, state, ...more },
  });

  const execute = async (job: PlannedJob): Promise<Outcome> => {
    const worker = job.batch.workers[job.batch.stages.find((stage) => stage.stage === job.stage)?.worker ?? ""];
    if (!worker) throw new JobFailure(`no worker is defined for stage ${job.stage}`);
    const placement = job.batch.stages.find((stage) => stage.stage === job.stage)?.placement;
    const variant = variantOf(worker, job);
    let gpuLock: Lock | undefined;
    if (variant.min_vram_mib > 0) {
      const card = await gpu();
      const elsewhere = placement === "auto" ? `; it cannot go to a rented GPU, ${RENTALS_DISABLED}` : "";
      if (card.total_vram_mib === null) throw new JobFailure(`the worker ${job.identity.tool.name} variant ${variant.name} needs a GPU and no local card was found${elsewhere}`);
      if (variant.min_vram_mib > card.total_vram_mib)
        throw new JobFailure(`the worker ${job.identity.tool.name} variant ${variant.name} needs ${variant.min_vram_mib} MiB of VRAM, the local card has ${card.total_vram_mib}${elsewhere}`);
      gpuLock = await lock(options.gpuLock, `${holder}, job ${job.asset}/${job.stage}`);
      const users = busyUsers(await gpu());
      if (users.length > 0) {
        await gpuLock.release();
        return { state: "held", reason: `the GPU is in use by ${users.map((user) => `${user.name} (pid ${user.pid}, ${user.used_mib} MiB)`).join(", ")}` };
      }
    }
    try {
      const run = prepare(store, job, worker, commit);
      const round = run.job.round;
      if (!run.resumed) {
        record(job, round, { state: "running" });
        await publish(stageEvent(job, round, "running"));
      }
      const result = await runOnWorker(worker, run);
      if (result.job_key !== job.key) throw new JobFailure(`the result is for job ${result.job_key}, not ${job.key}`);
      if (result.status === "failed") throw new JobFailure(result.error ?? "the worker reported a failure and gave no error");
      const outputs = await adoptOutputs(store, run.dir, run.job, result);
      const seed = job.identity.params["seed"];
      const produced = { outputs, metrics: result.metrics, provenance: { model_revision: result.model_revision, tool_versions: result.tool_versions, seed: typeof seed === "number" && Number.isInteger(seed) ? seed : null, assetgen_commit: run.job.assetgen_commit } };
      record(job, round, { state: "produced", ...produced });
      await publish(stageEvent(job, round, "produced"));
      record(job, round, { state: "checked", ...produced });
      await publish(stageEvent(job, round, "checked"));
      return { state: "checked" };
    } finally {
      await gpuLock?.release();
    }
  };

  const attempt = async (job: PlannedJob): Promise<Outcome> => {
    try {
      return await execute(job);
    } catch (error) {
      if (!(error instanceof JobFailure) && !(error instanceof ContractError)) throw error;
      const message = error.message;
      record(job, job.round, { state: "failed", error: message });
      await publish(stageEvent(job, job.round, "failed", { error: message }));
      return { state: "failed", error: message };
    } finally {
      rmSync(jobDir(store, job.key), { recursive: true, force: true });
    }
  };

  try {
    manifests = loadManifests(store, runnable);
    reviewed = applyReviews(store, manifests, readReviews(store));
    for (const asset of reviewed.changed) saveManifest(store, manifests.get(asset)!);

    const plansOf = (entry: QueueEntry) => planBatch(entry.batch, manifests, reviewed.decisions, attempted);
    removeJobFoldersNotIn(store, runnable.flatMap(plansOf));
    for (;;) {
      const job = nextJob(runnable.flatMap(plansOf), new Set(held.keys()));
      if (!job) break;
      const entry = runnable.find((candidate) => candidate.batch === job.batch)!;
      const counts = countsOf(entry.batch.name);
      if (!counts.touched) {
        const before = entry.state;
        counts.touched = true;
        setState(entry, "running");
        await publish(batchEvent(entry, before === "queued" ? "started" : "resumed", { state: "running" }));
      }
      const outcome = await attempt(job);
      attempted.add(job.key);
      if (outcome.state === "held") held.set(job.key, outcome.reason);
      else if (outcome.state === "failed") counts.failed += 1;
      else counts.ran += 1;
    }

    for (const entry of runnable) {
      const name = entry.batch.name;
      const plans = plansOf(entry);
      const counts = countsOf(name);
      for (const plan of plans) {
        if (plan.kind === "done") report.skipped += 1;
        else if (plan.kind === "failed") report.failed.push({ batch: name, asset: plan.asset, stage: plan.stage, error: plan.record.error ?? "" });
        else if (plan.kind === "waiting") report.waiting.push({ batch: name, asset: plan.asset, stage: plan.stage, reason: plan.reason });
        else report.waiting.push({ batch: name, asset: plan.asset, stage: plan.stage, reason: held.get(plan.key) ?? "not started" });
      }
      report.ran += counts.ran;
      report.skipped -= counts.ran;
      const state: BatchState = plans.some((plan) => plan.kind === "failed") ? "failed" : plans.some((plan) => plan.kind !== "done") ? "waiting" : "done";
      const changed = setState(entry, state);
      const waiting = plans.filter((plan) => plan.kind === "waiting" || plan.kind === "runnable").length;
      if (changed || counts.touched) await publish(batchEvent(entry, "finished", { state, ran: counts.ran, failed: counts.failed, waiting }));
    }
    for (const entry of entries) report.batches.push({ name: entry.batch.name, state: entry.state });
    report.ok = report.failed.length === 0 && report.refused.length === 0;
    return report;
  } finally {
    await storeLock.release();
  }
}
