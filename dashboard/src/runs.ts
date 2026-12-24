import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { envVar, NAME } from "../../core/src/compat.ts";
import { dryRun } from "../../core/src/rental/dry-run.ts";
import { rentedGroupOf } from "../../core/src/rental/provisioner.ts";
import { gpuWaitSeconds, readSettings } from "../../core/src/rental/settings.ts";
import { GPU_LOCK_NAME, isHeld, runnerLockName } from "../../core/src/runner/lock.ts";
import { applyReviews, entryProblems, loadManifests, planBatch, readReviews } from "../../core/src/runner/plan.ts";
import { Refusal, stagesHeldAfter } from "../../core/src/runner/queue.ts";
import { RUN_STARTED_BY } from "../../core/src/run-starter.ts";
import type { Batch } from "../../core/src/runner/schema.ts";
import { executorOf, queueAsRun } from "../../core/src/runner/stage-settings.ts";
import type { Config, Dashboard, FleetControl } from "./config.ts";
import { audit, throttle } from "./orchestrate.ts";
import { Refused } from "./review.ts";
import { stepsAndBatches } from "./steps.ts";

export type PlannedStage = { stage: string; label: string; assets: string[]; where: string };

export type RentalEstimate = {
  projected: number;
  spent: number;
  ceiling: number | null;
  waitSeconds: number;
  pricePerHour: number;
  limit: number | null;
};

export type RunPlan = {
  batches: number;
  jobs: number;
  stages: PlannedStage[];
  rental: RentalEstimate | null;
  problems: string[];
  refused: string | null;
  onHold: { batch: string; jobs: number }[];
};

function whereItRuns(batch: Batch, stage: string): string {
  const definition = batch.stages.find((each) => each.stage === stage);
  const place = definition ? executorOf(definition).place : "local";
  if (place === "rented") {
    const spec = rentedGroupOf(batch, stage)?.spec;
    const others = spec?.fallback_gpus?.length ?? 0;
    return `on a rented ${spec?.gpu_type ?? "GPU"}${others ? ` or one of ${others} other types` : ""}`;
  }
  if (place === "cpu") return "on this machine's CPU";
  if (place === "auto") return "on this machine's GPU or a rented one";
  return "on this machine's GPU";
}

type Queued = { batches: number; stages: PlannedStage[]; problems: string[] };

function stagesThatStart(store: string, labels: Record<string, string>): Queued {
  const problems: string[] = [];
  const entries = queueAsRun(store).filter((entry) => {
    if (entry.state === "stopped" || entry.state === "done") return false;
    const found = entryProblems(store, entry.batch);
    if (found.length) problems.push(`batch ${entry.batch.name} is refused: ${found.join("; ")}`);
    return found.length === 0;
  });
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
  return { batches: entries.length, stages: [...byStage.values()], problems };
}

function rentalEstimate(store: string): { estimate: RentalEstimate; refused: string | null } | null {
  const { rentals } = readSettings(store);
  if (rentals?.enabled !== true) return null;
  const waitSeconds = gpuWaitSeconds(rentals);
  try {
    const { report } = dryRun(store);
    return {
      estimate: {
        projected: report.projected_cost,
        spent: report.spent,
        ceiling: report.ceiling,
        waitSeconds,
        pricePerHour: Math.max(0, ...report.rentals.map((rental) => rental.price_per_hour * rental.gpu_count)),
        limit:
          report.rentals.length === 0 || report.rentals.some(({ max_cost }) => max_cost === null)
            ? null
            : report.rentals.reduce((sum, { max_cost }) => sum + (max_cost ?? 0), 0),
      },
      refused: report.would_refuse,
    };
  } catch (error) {
    if (error instanceof Refusal)
      return {
        estimate: { projected: 0, spent: 0, ceiling: null, waitSeconds, pricePerHour: 0, limit: null },
        refused: error.message,
      };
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
  const { batches, stages, problems } = stagesThatStart(store, config.steps.labels);
  const jobs = stages.reduce((sum, planned) => sum + planned.assets.length, 0);
  const rental = rentalEstimate(store);
  const refused =
    lockRefusal(store) ?? rental?.refused ?? (jobs === 0 ? (problems[0] ?? "no job in the queue can start now") : null);
  const onHold = stepsAndBatches(config)
    .batches.filter(({ step }) => step === "release")
    .map(({ name, stages }) => ({ batch: name, jobs: stages.total - stages.done }));
  return { batches, jobs, stages, rental: rental?.estimate ?? null, problems, refused, onHold };
}

const CLI = join(import.meta.dirname, "launch.mjs");
const LOCK_WAIT_MS = 10_000;
const LOCK_WAIT_MAX_MS = 60_000;
const LOCK_POLL_MS = 25;
const LOG_LINES_SHOWN = 3;
const LOGS_KEPT = 50;

function batchRunArgv(dashboard: Dashboard, config: Config, stamp: string): string[] {
  const batchRun = [
    process.execPath,
    CLI,
    "batch",
    "run",
    "--wait-for-gpu",
    ...(dashboard.configFile ? ["--config", dashboard.configFile] : []),
    ...(dashboard.storeFromOutside ? ["--store", config.store] : ["--project", config.id]),
  ];
  const underSystemd = Boolean(process.env.INVOCATION_ID);
  return underSystemd
    ? ["systemd-run", "--user", "--scope", "--quiet", "--collect", `--unit=${NAME}-run-${stamp}`, ...batchRun]
    : batchRun;
}

function runLog(env: NodeJS.ProcessEnv, stamp: string): string {
  const folder = join(env.XDG_STATE_HOME || join(env.HOME || homedir(), ".local", "state"), NAME, "runs");
  mkdirSync(folder, { recursive: true });
  const older = readdirSync(folder)
    .sort()
    .slice(0, -LOGS_KEPT + 1);
  for (const file of older) rmSync(join(folder, file), { force: true });
  return join(folder, `${stamp}.log`);
}

const lastLines = (file: string) =>
  readFileSync(file, "utf8").trim().split("\n").slice(-LOG_LINES_SHOWN).join(" ") || "the run ended at once";

function stopGroup(pid: number | undefined) {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {}
}

export function lockWaitOf(env: NodeJS.ProcessEnv): number {
  const asked = Number(envVar(env, "RUN_LOCK_WAIT_MS") || Number.NaN);
  return Number.isInteger(asked) && asked >= 1 && asked <= LOCK_WAIT_MAX_MS ? asked : LOCK_WAIT_MS;
}

async function startDetached(dashboard: Dashboard, config: Config, who: string): Promise<{ log: string }> {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const log = runLog(process.env, stamp);
  const out = openSync(log, "a");
  const [command, ...args] = batchRunArgv(dashboard, config, stamp) as [string, ...string[]];
  const env = { ...process.env, [RUN_STARTED_BY]: who };
  const child = spawn(command, args, { detached: true, stdio: ["ignore", out, out], env });
  closeSync(out);
  let exit: number | null | undefined;
  let failedToStart: string | undefined;
  child.once("exit", (code) => (exit = code));
  child.once("error", (error) => {
    failedToStart = `${command} could not start: ${error.message}`;
    exit = -1;
  });
  child.unref();
  const lockWaitMs = lockWaitOf(process.env);
  const until = Date.now() + lockWaitMs;
  let held = isHeld(runnerLockName(config.store));
  while (exit === undefined && !held && Date.now() < until) {
    await sleep(LOCK_POLL_MS);
    held = isHeld(runnerLockName(config.store));
  }
  if (exit !== undefined && exit !== 0) throw new Refused(409, failedToStart ?? lastLines(log));
  if (exit === undefined && !held) {
    stopGroup(child.pid);
    throw new Refused(504, `the run did not take the runner lock within ${lockWaitMs / 1000} s and was stopped`);
  }
  return { log };
}

export async function startRun(
  dashboard: Dashboard,
  config: Config,
  control: FleetControl,
  who: string,
  body: unknown,
  agentTask: string | undefined,
) {
  if (agentTask !== undefined) {
    audit(control, who, "run-start", [], 1);
    throw new Refused(403, `only a person starts a run, on the Pipeline page; refused for ${agentTask}`);
  }
  const plan = runPlan(config);
  if ((body as { dry_run?: unknown } | null)?.dry_run === true) return plan;
  throttle(control.actionsPerMinute);
  try {
    if (plan.refused) throw new Refused(409, plan.refused);
    const { log } = await startDetached(dashboard, config, who);
    audit(control, who, "run-start", [], 0);
    return { ...plan, started: true, log };
  } catch (error) {
    audit(control, who, "run-start", [], 1);
    throw error;
  }
}
