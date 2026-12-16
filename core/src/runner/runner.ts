import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { ContractError } from "../contract.ts";
import { type Job, type JobResult, type Manifest, parseJob, parseManifestV2, type StageRecord } from "../documents.ts";
import { readJson } from "../store.ts";
import { sha256OfFile } from "../verify.ts";
import type { Publisher } from "./events.ts";
import { copyFileAtomic, own, writeJsonAtomic } from "./files.ts";
import { busyUsers, type GpuProbe } from "./gpu.ts";
import { lock, type Lock, tryLock } from "./lock.ts";
import {
  applyReviews,
  entryProblems,
  isProduced,
  loadManifests,
  type Manifests,
  nextJob,
  planBatch,
  readReviews,
  type Reviewed,
  type StagePlan,
  type Todo,
} from "./plan.ts";
import { assertRunnerStore, PIPELINE, readQueue, Refusal, RENTALS_DISABLED, writeEntry } from "./queue.ts";
import type { BatchState, QueueEntry, RunnerEvent, Worker } from "./schema.ts";
import { JOB_FILE, JobFailure, leftWorkerEnds, resultOfAnEarlierRun, runOnWorker } from "./transport.ts";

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

const jobsDir = (store: string) => join(store, PIPELINE, "jobs");

function saveManifest(store: string, manifest: Manifest) {
  const path = join(store, manifest.id, "manifest.json");
  writeJsonAtomic(path, parseManifestV2(manifest, path));
}

function variantOf(worker: Worker, job: PlannedJob): { name: string; min_vram_mib: number } {
  const asked = job.identity.params.variant;
  const name = typeof asked === "string" ? asked : DEFAULT_VARIANT;
  const variant = own(worker.variants, name);
  if (!variant)
    throw new JobFailure(
      `the worker ${job.identity.tool.name} declares no variant ${name}; it has ${Object.keys(worker.variants).join(", ") || "none"}`,
    );
  return { name, ...variant };
}

const seedOf = (job: PlannedJob): number | null => {
  const seed = job.identity.params.seed;
  return typeof seed === "number" && Number.isInteger(seed) ? seed : null;
};

function jobDocument(job: PlannedJob, commit: string): Job {
  return {
    version: 2,
    job_key: job.key,
    asset: job.asset,
    round: job.round,
    stage: job.stage,
    inputs: Object.fromEntries(
      job.inputs.map((input) => [input.name, { path: `${INPUT_DIR}/${input.name}`, sha256: input.sha256 }]),
    ),
    params: job.identity.params,
    tool: job.identity.tool,
    image: job.identity.image,
    assetgen_commit: commit,
    output_dir: OUTPUT_DIR,
  };
}

function commitOfTheSameJobLeftIn(dir: string, planned: Job): string | undefined {
  const path = join(dir, JOB_FILE);
  if (!existsSync(path)) return undefined;
  try {
    const left = parseJob(readJson(path), path);
    return left.job_key === planned.job_key ? left.assetgen_commit : undefined;
  } catch (error) {
    if (error instanceof ContractError) return undefined;
    throw error;
  }
}

function prepareFolder(store: string, job: PlannedJob, document: Job, dir: string) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, OUTPUT_DIR), { recursive: true });
  for (const input of job.inputs) {
    const from = join(store, job.asset, input.file);
    const bytes = existsSync(from) ? readFileSync(from) : undefined;
    const actual = bytes ? createHash("sha256").update(bytes).digest("hex") : "missing";
    if (!bytes || actual !== input.sha256)
      throw new JobFailure(
        `the input ${input.file} is not the file its manifest names: it is ${actual}, the manifest says ${input.sha256}`,
      );
    mkdirSync(dirname(join(dir, INPUT_DIR, input.name)), { recursive: true });
    writeFileSync(join(dir, INPUT_DIR, input.name), bytes);
  }
  const path = join(dir, JOB_FILE);
  writeJsonAtomic(path, parseJob(document, path));
}

async function adoptOutputs(store: string, dir: string, job: Job, result: JobResult): Promise<Record<string, string>> {
  if (Object.keys(result.outputs).length === 0) throw new JobFailure("the worker reported ok and named no output");
  for (const [file, named] of Object.entries(result.outputs)) {
    const written = join(dir, job.output_dir, file);
    if (!lstatSync(written, { throwIfNoEntry: false })?.isFile())
      throw new JobFailure(`the output ${file} is not a file in ${job.output_dir}/`);
    const actual = await sha256OfFile(written);
    if (actual !== named)
      throw new JobFailure(
        `the output ${file} is not the file the result names: it is ${actual}, the result says ${named}`,
      );
  }
  const adopted: Record<string, string> = {};
  for (const [file, sha256] of Object.entries(result.outputs)) {
    const path = `${job.stage}/${job.round}/${file}`;
    copyFileAtomic(join(dir, job.output_dir, file), join(store, job.asset, path));
    adopted[path] = sha256;
  }
  return adopted;
}

async function removeJobFoldersNotIn(store: string, plans: StagePlan[]) {
  if (!existsSync(jobsDir(store))) return;
  const toRun = new Set(plans.flatMap((plan) => (plan.kind === "runnable" ? [plan.key] : [])));
  for (const key of readdirSync(jobsDir(store))) {
    await leftWorkerEnds(join(jobsDir(store), key));
    if (!toRun.has(key)) rmSync(join(jobsDir(store), key), { recursive: true, force: true });
  }
}

export async function runQueue(options: RunOptions): Promise<RunReport> {
  assertRunnerStore(options.store);
  const holder = `runner pid ${process.pid}`;
  const storeLock = await tryLock(
    `assetgen-runner-${createHash("sha256").update(realpathSync(options.store)).digest("hex")}`,
    holder,
  );
  if ("heldBy" in storeLock)
    throw new Refusal(`another runner is working on ${options.store} (${storeLock.heldBy}); wait for it to end`);
  try {
    return await runAsTheOnlyRunner(options, holder);
  } finally {
    await storeLock.release();
  }
}

async function runAsTheOnlyRunner(options: RunOptions, holder: string): Promise<RunReport> {
  const { store, gpu, commit } = options;
  const warn = options.warn ?? (() => {});

  let publishingFailed = false;
  const publish = async (event: RunnerEvent) => {
    try {
      await options.publish(event);
    } catch (error) {
      if (!publishingFailed) warn(`events are not published: ${(error as Error).message}`);
      publishingFailed = true;
    }
  };
  const uniqueKey = (...parts: string[]) => [...parts, new Date().toISOString(), process.hrtime.bigint()].join("/");

  const report: RunReport = { ok: true, ran: 0, skipped: 0, failed: [], waiting: [], refused: [], batches: [] };
  const queue = readQueue(store);
  const entries = queue.filter((entry) => options.only === undefined || entry.batch.name === options.only);
  if (options.only !== undefined && entries.length === 0)
    throw new Refusal(`no batch named ${options.only} is in the queue`);
  const failed = new Map<string, string>();
  const ranKeys = new Set<string>();
  const held = new Map<string, string>();
  const ranIn = new Map<string, { ran: number; failed: number; touched: boolean }>();
  const countsOf = (batch: string) => {
    const counts = ranIn.get(batch) ?? { ran: 0, failed: 0, touched: false };
    ranIn.set(batch, counts);
    return counts;
  };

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
    return {
      type: `assetgen.batch.${what}`,
      subject: name,
      key: uniqueKey(name, what),
      correlation: name,
      data: { batch: name, ...data },
    };
  };

  const runnable: QueueEntry[] = [];
  for (const entry of entries) {
    const problems = entryProblems(store, entry.batch);
    if (problems.length === 0) {
      runnable.push(entry);
      continue;
    }
    const reason = problems.join("; ");
    report.refused.push({ batch: entry.batch.name, reason });
    if (setState(entry, "refused", reason)) await publish(batchEvent(entry, "refused", { state: "refused", reason }));
  }

  const everyValidEntry = queue.filter((entry) => entryProblems(store, entry.batch).length === 0);
  const manifests: Manifests = loadManifests(store, everyValidEntry);
  let reviewed: Reviewed = { changed: new Set(), decisions: new Map() };
  const readTheReviews = () => {
    reviewed = applyReviews(store, manifests, readReviews(store));
    for (const asset of reviewed.changed) {
      const manifest = manifests.get(asset);
      if (manifest) saveManifest(store, manifest);
    }
  };
  const plansOf = (entry: QueueEntry) => planBatch(entry.batch, manifests, reviewed.decisions, failed);

  const record = (job: PlannedJob, more: Partial<StageRecord> & { state: StageRecord["state"] }) => {
    const manifest = manifests.get(job.asset) ?? {
      version: 2 as const,
      project: job.batch.project,
      id: job.asset,
      kind: job.batch.assets.find((asset) => asset.id === job.asset)?.kind ?? "",
      rounds: {},
    };
    manifests.set(job.asset, manifest);
    const round = own(manifest.rounds, job.round) ?? {
      created_at: new Date().toISOString(),
      ...(job.redo ? { redo_of: job.redo.of, comment: job.redo.comment } : {}),
      stages: {},
    };
    const before = own(round.stages, job.stage);
    if (before && before.job_key !== job.key && (isProduced(before) || before.state === "redo"))
      throw new Error(`round ${job.round} of ${job.asset} already holds a produced ${job.stage}: it is not rewritten`);
    manifest.rounds = { ...manifest.rounds, [job.round]: round };
    round.stages = {
      ...round.stages,
      [job.stage]: {
        job_key: job.key,
        inputs: job.identity.inputs,
        params: job.identity.params,
        tool: job.identity.tool,
        image: job.identity.image,
        outputs: {},
        metrics: {},
        provenance: { model_revision: null, tool_versions: {}, seed: seedOf(job), assetgen_commit: commit },
        ...more,
      },
    };
    saveManifest(store, manifest);
  };

  const stageEvent = (job: PlannedJob, state: string, more: object = {}): RunnerEvent => ({
    type: `assetgen.stage.${state}`,
    subject: `${job.asset}/${job.stage}`,
    key: uniqueKey(job.batch.name, job.key, state),
    correlation: job.batch.name,
    data: {
      batch: job.batch.name,
      asset: job.asset,
      stage: job.stage,
      round: job.round,
      job_key: job.key,
      state,
      ...more,
    },
  });

  const finish = async (
    job: PlannedJob,
    dir: string,
    document: Job,
    result: JobResult,
    producedAtCommit: string,
  ): Promise<Outcome> => {
    if (result.job_key !== job.key) throw new JobFailure(`the result is for job ${result.job_key}, not ${job.key}`);
    if (result.status === "failed")
      throw new JobFailure(result.error ?? "the worker reported a failure and gave no error");
    const outputs = await adoptOutputs(store, dir, document, result);
    const produced = {
      outputs,
      metrics: result.metrics,
      provenance: {
        model_revision: result.model_revision,
        tool_versions: result.tool_versions,
        seed: seedOf(job),
        assetgen_commit: producedAtCommit,
      },
    };
    record(job, { state: "produced", ...produced });
    await publish(stageEvent(job, "produced"));
    record(job, { state: "checked", ...produced });
    await publish(stageEvent(job, "checked"));
    return { state: "checked" };
  };

  const definitionOf = (job: PlannedJob) => job.batch.stages.find((stage) => stage.stage === job.stage);
  const workerOf = (job: PlannedJob) => own(job.batch.workers, definitionOf(job)?.worker ?? "");

  const execute = async (job: PlannedJob): Promise<Outcome> => {
    const definition = definitionOf(job);
    const worker = workerOf(job);
    if (!worker) throw new JobFailure(`no worker is defined for stage ${job.stage}`);
    const variant = variantOf(worker, job);
    const dir = join(jobsDir(store), job.key);
    const document = jobDocument(job, commit);
    const cardFor = (card: Awaited<ReturnType<GpuProbe>>): number => {
      const elsewhere = definition?.placement === "auto" ? `; it cannot go to a rented GPU, ${RENTALS_DISABLED}` : "";
      if (card.total_vram_mib === null)
        throw new JobFailure(
          `the worker ${job.identity.tool.name} variant ${variant.name} needs a GPU and no local card was found${elsewhere}`,
        );
      if (variant.min_vram_mib > card.total_vram_mib)
        throw new JobFailure(
          `the worker ${job.identity.tool.name} variant ${variant.name} needs ${variant.min_vram_mib} MiB of VRAM, the local card has ${card.total_vram_mib}${elsewhere}`,
        );
      return card.total_vram_mib;
    };
    const needsGpu = variant.min_vram_mib > 0;
    if (needsGpu) cardFor(await gpu());
    const gpuLock: Lock | undefined = needsGpu
      ? await lock(options.gpuLock, `${holder}, job ${job.asset}/${job.stage}`)
      : undefined;
    try {
      const leftAtCommit = commitOfTheSameJobLeftIn(dir, document);
      const left = leftAtCommit === undefined ? undefined : await resultOfAnEarlierRun(worker, { dir, job: document });
      if (left && leftAtCommit !== undefined) {
        const taken = await finish(job, dir, document, left, leftAtCommit).catch((error: unknown) => {
          if (!(error instanceof JobFailure) && !(error instanceof ContractError)) throw error;
          return undefined;
        });
        if (taken) return taken;
      }
      if (needsGpu) {
        const card = await gpu();
        cardFor(card);
        const users = busyUsers(card);
        if (users.length > 0)
          return {
            state: "held",
            reason: `the GPU is in use by ${users.map((user) => `${user.name} (pid ${user.pid}, ${user.used_mib} MiB)`).join(", ")}`,
          };
      }
      prepareFolder(store, job, document, dir);
      record(job, { state: "running" });
      await publish(stageEvent(job, "running"));
      return await finish(job, dir, document, await runOnWorker(worker, { dir, job: document }), commit);
    } finally {
      await gpuLock?.release();
    }
  };

  const isFileSystemError = (error: unknown): error is NodeJS.ErrnoException =>
    error instanceof Error && typeof (error as NodeJS.ErrnoException).code === "string" && "syscall" in error;

  const attempt = async (job: PlannedJob): Promise<Outcome> => {
    const outcome = await execute(job).catch(async (error: unknown): Promise<Outcome> => {
      if (!(error instanceof JobFailure) && !(error instanceof ContractError) && !isFileSystemError(error)) throw error;
      record(job, { state: "failed", error: error.message });
      await publish(stageEvent(job, "failed", { error: error.message }));
      return { state: "failed", error: error.message };
    });
    const workerMayStillHoldIt =
      outcome.state === "held" || (outcome.state === "failed" && workerOf(job)?.transport.kind === "http");
    if (!workerMayStillHoldIt) rmSync(join(jobsDir(store), job.key), { recursive: true, force: true });
    return outcome;
  };

  readTheReviews();
  await removeJobFoldersNotIn(store, everyValidEntry.flatMap(plansOf));
  for (;;) {
    readTheReviews();
    const job = nextJob(runnable.flatMap(plansOf), new Set(held.keys()));
    if (!job) break;
    const entry = runnable.find((candidate) => candidate.batch === job.batch);
    if (!entry) throw new Error(`the planned job ${job.asset}/${job.stage} names no runnable batch`);
    const counts = countsOf(entry.batch.name);
    if (!counts.touched) {
      const before = entry.state;
      counts.touched = true;
      setState(entry, "running");
      await publish(batchEvent(entry, before === "queued" ? "started" : "resumed", { state: "running" }));
    }
    const outcome = await attempt(job);
    if (outcome.state === "held") held.set(job.key, outcome.reason);
    else if (outcome.state === "failed") {
      failed.set(job.key, outcome.error);
      counts.failed += 1;
    } else {
      ranKeys.add(job.key);
      counts.ran += 1;
    }
  }

  for (const entry of runnable) {
    const name = entry.batch.name;
    const plans = plansOf(entry);
    const counts = countsOf(name);
    for (const plan of plans) {
      if (plan.kind === "failed")
        report.failed.push({ batch: name, asset: plan.asset, stage: plan.stage, error: plan.error });
      else if (plan.kind === "waiting")
        report.waiting.push({ batch: name, asset: plan.asset, stage: plan.stage, reason: plan.reason });
      else if (plan.kind === "runnable")
        report.waiting.push({
          batch: name,
          asset: plan.asset,
          stage: plan.stage,
          reason: held.get(plan.key) ?? "not started",
        });
    }
    report.ran += counts.ran;
    report.skipped += plans.filter((plan) => plan.kind === "done" && !ranKeys.delete(plan.record.job_key)).length;
    const state: BatchState = plans.some((plan) => plan.kind === "failed")
      ? "failed"
      : plans.some((plan) => plan.kind !== "done")
        ? "waiting"
        : "done";
    const changed = setState(entry, state);
    const waiting = plans.filter((plan) => plan.kind === "waiting" || plan.kind === "runnable").length;
    if (changed || counts.touched)
      await publish(batchEvent(entry, "finished", { state, ran: counts.ran, failed: counts.failed, waiting }));
  }
  for (const entry of entries) report.batches.push({ name: entry.batch.name, state: entry.state });
  report.ok = report.failed.length === 0 && report.refused.length === 0;
  return report;
}
