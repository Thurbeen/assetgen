import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { envVar, NAME } from "../../core/src/compat.ts";
import { gpuWaitSeconds, readSettings } from "../../core/src/rental/settings.ts";
import { RUN_STARTED_BY } from "../../core/src/run-starter.ts";
import { isHeld, runnerLockName } from "../../core/src/runner/lock.ts";
import { ContractError } from "../../core/src/contract.ts";
import { MARKER, Refusal } from "../../core/src/runner/queue.ts";
import { ALL_LOCAL, type WhichBatches } from "../../core/src/runner/which-batches.ts";
import { leftOutOfAllLocal, type ReadyBatch } from "../../core/src/ready-batches.ts";
import { type DryRunReport, dryRunOf } from "./dry-run.ts";
import type { Config, Dashboard, AccessControl } from "./config.ts";
import { audit, throttle } from "./access.ts";
import { Refused } from "./review.ts";
import { runCommandsIn } from "./lines.ts";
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
  by_name: ReadyBatch[];
};

function rentalEstimate(
  { will_rent: rentals, rentals_on, unpriced, spent, ceiling }: DryRunReport,
  store: string,
): RentalEstimate | null {
  if (!rentals_on || unpriced.length > 0) return null;
  const limits = rentals.map(({ max_cost }) => max_cost);
  return {
    projected: rentals.reduce((sum, rental) => sum + rental.projected_cost, 0),
    spent,
    ceiling,
    waitSeconds: gpuWaitSeconds(readSettings(store).rentals),
    pricePerHour: Math.max(0, ...rentals.map(({ price_per_hour, gpu_count }) => price_per_hour * gpu_count)),
    limit:
      limits.length === 0 || limits.includes(null) ? null : limits.reduce<number>((sum, max) => sum + (max ?? 0), 0),
  };
}

function byStage(planned: DryRunReport["stages"]): PlannedStage[] {
  const stages = new Map<string, PlannedStage>();
  for (const { stage, label, assets, where } of planned) {
    const key = `${stage} ${where}`;
    const known = stages.get(key)?.assets ?? [];
    stages.set(key, { stage, label, where, assets: [...new Set([...known, ...assets])] });
  }
  return [...stages.values()];
}

function planOrRefusal(dashboard: Dashboard, config: Config, only: WhichBatches): DryRunReport {
  if (!existsSync(config.store))
    throw new Refused(
      409,
      `the store ${config.store} cannot be found: mount its disk, or change its folder on the Settings page`,
    );
  if (!existsSync(join(config.store, MARKER)))
    throw new Refused(409, "nothing can be run on this store: it only shows what another program makes");
  try {
    return dryRunOf({ dashboard, config, env: process.env }, only);
  } catch (error) {
    if (error instanceof Refusal || error instanceof ContractError) throw new Refused(409, error.message);
    throw error;
  }
}

export function runPlan(dashboard: Dashboard, config: Config, only: WhichBatches): RunPlan {
  const plan = planOrRefusal(dashboard, config, only);
  const refused = plan.would_refuse ?? plan.unpriced[0] ?? null;
  const onHold = stepsAndBatches(config)
    .batches.filter(({ step }) => step === "release")
    .map(({ name, stages }) => ({ batch: name, jobs: stages.total - stages.done }));
  return {
    batches: new Set(plan.stages.map(({ batch }) => batch)).size,
    jobs: plan.jobs,
    stages: byStage(plan.stages),
    rental: only === ALL_LOCAL ? null : rentalEstimate(plan, config.store),
    problems: plan.problems.filter((problem) => problem !== refused && !plan.not_for_an_agent.includes(problem)),
    refused,
    onHold,
    by_name:
      only === ALL_LOCAL
        ? leftOutOfAllLocal(config.store, runCommandsIn({ dashboard, config, env: process.env }, false))
        : [],
  };
}

const CLI = join(import.meta.dirname, "launch.mjs");
const LOCK_WAIT_MS = 10_000;
const LOCK_WAIT_MAX_MS = 60_000;
const LOCK_POLL_MS = 25;
const LOG_LINES_SHOWN = 3;
const LOGS_KEPT = 50;

function batchRunArgv(dashboard: Dashboard, config: Config, stamp: string, only: WhichBatches): string[] {
  const batchRun = [
    process.execPath,
    CLI,
    "batch",
    "run",
    only === ALL_LOCAL ? "--all" : only,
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

async function startDetached(
  dashboard: Dashboard,
  config: Config,
  who: string,
  only: WhichBatches,
): Promise<{ log: string }> {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const log = runLog(process.env, stamp);
  const out = openSync(log, "a");
  const [command, ...args] = batchRunArgv(dashboard, config, stamp, only) as [string, ...string[]];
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

function batchesAskedIn(body: unknown): WhichBatches {
  const { batch } = (body ?? {}) as { batch?: unknown };
  if (batch === undefined) return ALL_LOCAL;
  if (typeof batch === "string" && batch !== "") return batch;
  throw new Refused(400, "batch must be the name of a batch");
}

export async function startRun(
  dashboard: Dashboard,
  config: Config,
  control: AccessControl,
  who: string,
  body: unknown,
  agentTask: string | undefined,
) {
  if (agentTask !== undefined) {
    audit(control, who, "run-start", [], 1);
    throw new Refused(403, `only a person starts a run, on the dashboard page; refused for ${agentTask}`);
  }
  const only = batchesAskedIn(body);
  const plan = runPlan(dashboard, config, only);
  if ((body as { dry_run?: unknown } | null)?.dry_run === true) return plan;
  throttle(control.actionsPerMinute);
  try {
    if (plan.refused) throw new Refused(409, plan.refused);
    const { log } = await startDetached(dashboard, config, who, only);
    audit(control, who, "run-start", [], 0);
    return { ...plan, started: true, log };
  } catch (error) {
    audit(control, who, "run-start", [], 1);
    throw error;
  }
}
