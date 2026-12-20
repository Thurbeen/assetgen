import { execFileSync } from "node:child_process";
import { envVar } from "../compat.ts";
import { parseBatch } from "../documents.ts";
import { refuseOverAgentCap } from "../estimate.ts";
import type { Rentals } from "../rental/provisioner.ts";
import { fleetPublisher, silent } from "./events.ts";
import { nvidiaSmiProbe } from "./gpu.ts";
import { GPU_LOCK_NAME } from "./lock.ts";
import { applyReviews, loadManifests, planBatch, readReviews } from "./plan.ts";
import { addToQueue, Refusal, readQueue } from "./queue.ts";
import type { Batch, QueueEntry } from "./schema.ts";
import { resumeBatch } from "./stop.ts";
import { type RunReport, runQueue } from "./runner.ts";

const EXIT_FAILED = 1;

function commit(): string {
  const given = envVar(process.env, "COMMIT");
  if (given) return given;
  try {
    return execFileSync("git", ["-C", import.meta.dirname, "rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "unknown";
  }
}

function closeRentalsOnASignal(rentals: Rentals) {
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      void rentals.closeAll("stopped").finally(() => process.exit(EXIT_FAILED));
    });
}

export function runLocally(
  store: string,
  only: string | undefined,
  warn: (message: string) => void,
): Promise<RunReport> {
  const fleet = fleetPublisher();
  if (!fleet) warn("fleet is not installed: events are not published");
  return runQueue({
    store,
    onRentals: closeRentalsOnASignal,
    publish: fleet ?? silent,
    gpu: nvidiaSmiProbe(),
    gpuLock: envVar(process.env, "GPU_LOCK") || GPU_LOCK_NAME,
    commit: commit(),
    warn,
    ...(only === undefined ? {} : { only }),
  });
}

export function runLines(report: RunReport): string[] {
  return [
    ...report.refused.map((r) => `refused  batch ${r.batch}: ${r.reason}`),
    ...report.failed.map((f) => `failed   ${f.asset}  ${f.stage}  (batch ${f.batch}): ${f.error}`),
    ...report.waiting.map((w) => `waiting  ${w.asset}  ${w.stage}  (batch ${w.batch}): ${w.reason}`),
    ...report.rentals.map(
      (r) =>
        `rented   batch ${r.batch}, worker ${r.worker}: ${r.outcome}, ${r.jobs} jobs ran, ${r.remaining} remain${r.cost === undefined ? "" : `, $${r.cost.toFixed(4)} for ${(r.billed_seconds ?? 0).toFixed(1)} s`}${r.reason ? ` (${r.reason})` : ""}`,
    ),
    ...report.batches.map((b) => `batch ${b.name}: ${b.state}`),
    `${report.ok ? "ok" : "FAILED"}: ${report.ran} jobs ran, ${report.skipped} skipped, ${report.failed.length} failed, ${report.waiting.length} waiting, ${report.refused.length} batches refused`,
  ];
}

export function queueBatch(store: string, raw: unknown, file: string, agentTask: string | undefined) {
  const batch = parseBatch(raw, file);
  refuseOverAgentCap(store, batch.stages, batch.assets.length, agentTask);
  return addToQueue(store, batch, file);
}

export function resumeCapped(store: string, name: string, agentTask: string | undefined) {
  const stopped = readQueue(store).find((entry) => entry.batch.name === name)?.batch;
  if (stopped) refuseOverAgentCap(store, stopped.stages, stopped.assets.length, agentTask);
  return resumeBatch(store, name);
}

export type StageOnly = { asset: string; stage: string };

function stagesUpTo(batch: Batch, stage: string): Batch["stages"] {
  const needed = new Set([stage]);
  for (const definition of [...batch.stages].reverse())
    if (needed.has(definition.stage)) for (const need of definition.needs) needed.add(need);
  return batch.stages.filter((definition) => needed.has(definition.stage));
}

export function stageOnlyBatch(store: string, { asset, stage }: StageOnly): Batch {
  const alone = `.${asset}.${stage}`;
  const queue = readQueue(store);
  const source = queue.findLast(
    (entry) =>
      !entry.batch.name.endsWith(alone) &&
      entry.batch.assets.some((spec) => spec.id === asset) &&
      entry.batch.stages.some((definition) => definition.stage === stage),
  )?.batch;
  if (!source) throw new Refusal(`no batch in the queue runs ${stage} for ${asset}`);
  const { stop_after: _held, ...rest } = source;
  const batch: Batch = {
    ...rest,
    name: `${source.name}${alone}`,
    stages: stagesUpTo(source, stage),
    assets: source.assets.filter((spec) => spec.id === asset),
  };
  const entry: QueueEntry = { version: 2, state: "queued", added_at: new Date().toISOString(), batch };
  const manifests = loadManifests(store, [entry]);
  const { decisions } = applyReviews(store, manifests, readReviews(store));
  const target = planBatch(store, batch, manifests, decisions).find((plan) => plan.stage === stage);
  if (target?.kind === "waiting") throw new Refusal(`${stage} of ${asset} cannot run alone: ${target.reason}`);
  if (target?.kind === "done")
    throw new Refusal(
      `${stage} of ${asset} is already produced in round ${batch.round}: ask for a redo to run it again`,
    );
  if (target?.kind === "runnable" && target.previous?.state === "stopped")
    throw new Refusal(
      `${stage} of ${asset} is stopped: ${target.previous.stop?.reason ?? "by a person"}; resume its batch to run it`,
    );
  if (queue.some((queued) => queued.batch.name === batch.name))
    throw new Refusal(`${stage} of ${asset} is already queued alone in batch ${batch.name}`);
  return batch;
}

export function queueStageOnly(store: string, request: StageOnly, agentTask: string | undefined) {
  const batch = stageOnlyBatch(store, request);
  const target = batch.stages.filter((definition) => definition.stage === request.stage);
  refuseOverAgentCap(store, target, 1, agentTask);
  return addToQueue(store, batch, `the ${request.stage} of ${request.asset} alone`);
}
