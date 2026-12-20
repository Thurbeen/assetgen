import { execFileSync } from "node:child_process";
import { envVar } from "../compat.ts";
import { parseBatch } from "../documents.ts";
import { refuseOverAgentCap } from "../estimate.ts";
import type { Rentals } from "../rental/provisioner.ts";
import { fleetPublisher, silent } from "./events.ts";
import { nvidiaSmiProbe } from "./gpu.ts";
import { GPU_LOCK_NAME } from "./lock.ts";
import { addToQueue, readQueue } from "./queue.ts";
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
