import { envVar } from "../../core/src/compat.ts";
import { dryRun } from "../../core/src/rental/dry-run.ts";
import { rentedGroupOf } from "../../core/src/rental/provisioner.ts";
import { readSettings } from "../../core/src/rental/settings.ts";
import { GPU_LOCK_NAME, isHeld, runnerLockName } from "../../core/src/runner/lock.ts";
import { runLocally } from "../../core/src/runner/local.ts";
import { applyReviews, entryProblems, loadManifests, planBatch, readReviews } from "../../core/src/runner/plan.ts";
import { Refusal, stagesHeldAfter } from "../../core/src/runner/queue.ts";
import type { Batch } from "../../core/src/runner/schema.ts";
import { executorOf, queueAsRun } from "../../core/src/runner/stage-settings.ts";
import type { Config, FleetControl } from "./config.ts";
import { audit, throttle } from "./orchestrate.ts";
import { Refused } from "./review.ts";

export type PlannedStage = { stage: string; label: string; assets: string[]; where: string };

export type RentalEstimate = { projected: number; spent: number; ceiling: number | null };

export type RunPlan = {
  batches: number;
  jobs: number;
  stages: PlannedStage[];
  rental: RentalEstimate | null;
  refused: string | null;
};

function whereItRuns(batch: Batch, stage: string): string {
  const definition = batch.stages.find((each) => each.stage === stage);
  const place = definition ? executorOf(definition).place : "local";
  if (place === "rented") return `on a rented ${rentedGroupOf(batch, stage)?.spec.gpu_type ?? "GPU"}`;
  if (place === "cpu") return "on this machine's CPU";
  if (place === "auto") return "on this machine's GPU or a rented one";
  return "on this machine's GPU";
}

function stagesThatStart(store: string, labels: Record<string, string>): { batches: number; stages: PlannedStage[] } {
  const entries = queueAsRun(store).filter(
    (entry) =>
      entry.state !== "stopped" &&
      entry.state !== "done" &&
      entryProblems(store, entry.batch, { rentalGate: false }).length === 0,
  );
  const manifests = loadManifests(store, entries);
  const { decisions } = applyReviews(store, manifests, readReviews(store));
  const byStage = new Map<string, PlannedStage>();
  for (const { batch } of entries) {
    const held = stagesHeldAfter(batch);
    for (const plan of planBatch(store, batch, manifests, decisions)) {
      if (plan.kind !== "runnable" || held.has(plan.stage)) continue;
      const planned = byStage.get(plan.stage) ?? {
        stage: plan.stage,
        label: labels[plan.stage] ?? plan.stage,
        assets: [],
        where: whereItRuns(batch, plan.stage),
      };
      if (!planned.assets.includes(plan.asset)) planned.assets.push(plan.asset);
      byStage.set(plan.stage, planned);
    }
  }
  return { batches: entries.length, stages: [...byStage.values()] };
}

function rentalEstimate(store: string): { estimate: RentalEstimate; refused: string | null } | null {
  if (readSettings(store).rentals?.enabled !== true) return null;
  try {
    const { report } = dryRun(store);
    return {
      estimate: { projected: report.projected_cost, spent: report.spent, ceiling: report.ceiling },
      refused: report.would_refuse,
    };
  } catch (error) {
    if (error instanceof Refusal)
      return { estimate: { projected: 0, spent: 0, ceiling: null }, refused: error.message };
    throw error;
  }
}

const gpuLockName = () => envVar(process.env, "GPU_LOCK") || GPU_LOCK_NAME;

function lockRefusal(store: string): string | null {
  if (isHeld(runnerLockName(store))) return "another runner is working on this store: wait for it to end";
  if (isHeld(gpuLockName())) return "another GPU stage is running: the 8 GB card runs one GPU stage at a time";
  return null;
}

export function runPlan(config: Config): RunPlan {
  const { store } = config;
  const { batches, stages } = stagesThatStart(store, config.steps.labels);
  const jobs = stages.reduce((sum, planned) => sum + planned.assets.length, 0);
  const rental = rentalEstimate(store);
  const refused = lockRefusal(store) ?? rental?.refused ?? (jobs === 0 ? "no job in the queue can start now" : null);
  return { batches, jobs, stages, rental: rental?.estimate ?? null, refused };
}

export async function startRun(
  config: Config,
  control: FleetControl,
  who: string,
  body: unknown,
  agentTask: string | undefined,
) {
  if (agentTask !== undefined)
    throw new Refused(403, `only a person starts a run, on the Pipeline page; refused for ${agentTask}`);
  const plan = runPlan(config);
  if ((body as { dry_run?: unknown } | null)?.dry_run === true) return plan;
  throttle(control.actionsPerMinute);
  if (plan.refused) {
    audit(control, who, "run-start", [], 1);
    throw new Refused(409, plan.refused);
  }
  audit(control, who, "run-start", [], 0);
  runLocally(config.store, undefined, (message) => console.error(`run: ${message}`)).catch((error: unknown) =>
    console.error(`run: ${(error as Error).message}`),
  );
  return { ...plan, started: true };
}
