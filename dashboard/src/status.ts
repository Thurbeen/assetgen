import { envVar, NAME } from "../../core/src/compat.ts";
import { PREVIEW_STAGE } from "../../core/src/designs.ts";
import { readDirections, waiting as directionWaiting } from "../../core/src/references/direction.ts";
import { agentCapOf } from "../../core/src/rental/settings.ts";
import { GPU_LOCK_NAME, isHeld, runnerLockName } from "../../core/src/runner/lock.ts";
import type { Config } from "./config.ts";
import { IMAGE_REVIEW, type InboxItem, inbox } from "./inbox.ts";
import { steps } from "./steps.ts";

export type Standing =
  "on hold" | "ready to start" | "waiting for you" | "running" | "refused" | "stopped" | "failed" | "done";

export type JobCounts = { done: number; failed: number; total: number };

export type BatchStanding = { name: string; standing: Standing; jobs: JobCounts; reason?: string; next?: string };

export type RunningStage = {
  batch: string;
  asset: string;
  stage: string;
  on: string;
  since?: string;
  cost?: number;
  progress?: string;
};

export type WaitingForYou = { what: string; asset?: string; stage?: string; round?: string; next: string };

export type FailedStage = { batch: string; asset: string; stage: string; error: string; next: string };

export type MachineUp = {
  name: string;
  batch: string;
  gpu_type: string;
  state: string;
  cost: number;
  forgotten: boolean;
};

export type Status = {
  project: string;
  store: string;
  problem?: string;
  runner: { working: boolean; gpu_busy: boolean };
  batches: BatchStanding[];
  running: RunningStage[];
  waiting_for_you: WaitingForYou[];
  failed: FailedStage[];
  spend: {
    rentals: "on" | "off";
    spent: number;
    ceiling: number | null;
    remaining: number | null;
    agent_cap: number;
    machines_up: MachineUp[];
  };
};

type Report = ReturnType<typeof steps>;
type ReportRun = Report["assets"][number]["runs"][number];
type ReportStep = ReportRun["steps"][number];
type Placed = { asset: string; run: ReportRun; step: ReportStep };

const ON_THE_PAGE = "on the page: no command yet";

const startOf = (batch: string) => `${NAME} batch run ${batch}`;

function decisionOf({ asset, stage, round, gate }: InboxItem): WaitingForYou {
  if (stage === PREVIEW_STAGE)
    return { what: "pick a design", asset, stage, round, next: `${NAME} gate pick ${asset} ${round} DESIGN` };
  if (stage === IMAGE_REVIEW) return { what: "review its images", asset, round, next: ON_THE_PAGE };
  if (gate === "qa")
    return { what: "pass or fail QA", asset, stage, round, next: `${NAME} review pass ${asset} ${round} ${stage}` };
  return { what: "approve or redo", asset, stage, round, next: `${NAME} review approve ${asset} ${round} ${stage}` };
}

function directionToConfirm(store: string): WaitingForYou[] {
  try {
    const proposed = directionWaiting(readDirections(store));
    return proposed ? [{ what: `confirm direction ${proposed.version}`, next: ON_THE_PAGE }] : [];
  } catch {
    return [];
  }
}

const STANDING_ORDER: Standing[] = [
  "running",
  "failed",
  "refused",
  "waiting for you",
  "ready to start",
  "on hold",
  "stopped",
  "done",
];

function jobCounts(placed: Placed[]): JobCounts {
  const stages = placed.filter(({ step }) => step.kind === "stage");
  return {
    done: stages.filter(({ step }) => step.state === "done").length,
    failed: stages.filter(({ step }) => step.state === "failed").length,
    total: stages.length,
  };
}

type Stand = Omit<BatchStanding, "name" | "jobs">;

function standOf(name: string, placed: Placed[], waitsForYou: boolean, runnerWorks: boolean): Stand {
  const run = placed[0]?.run;
  const chips = placed.map(({ step }) => step.chip);
  const stageChips = placed.filter(({ step }) => step.kind === "stage").map(({ step }) => step.chip);
  if (run?.refusal) return { standing: "refused", reason: run.refusal };
  if (run?.stop) return { standing: "stopped", reason: run.stop, next: `${NAME} batch resume ${name}` };
  if (chips.includes("running"))
    return runnerWorks
      ? { standing: "running" }
      : { standing: "ready to start", reason: "its runner ended while it ran", next: startOf(name) };
  if (chips.includes("failed")) return { standing: "failed", next: startOf(name) };
  if (waitsForYou || chips.includes("waiting-for-you")) return { standing: "waiting for you" };
  if (stageChips.includes("queued")) return { standing: "ready to start", next: startOf(name) };
  const blocked = placed.find(({ step }) => step.chip === "blocked");
  if (blocked)
    return {
      standing: "on hold",
      reason: blocked.step.detail,
      ...(run?.stopAfter ? { next: `${NAME} batch resume ${name}` } : {}),
    };
  return { standing: "done" };
}

function standingOf(name: string, placed: Placed[], waitsForYou: boolean, runnerWorks: boolean): BatchStanding {
  return { name, jobs: jobCounts(placed), ...standOf(name, placed, waitsForYou, runnerWorks) };
}

function runningStage({ asset, run, step }: Placed): RunningStage {
  const { progress, rental } = step;
  return {
    batch: run.batch,
    asset,
    stage: step.stage,
    on: rental ? `a rented ${rental.gpu_type}` : "this machine",
    ...(step.started_at ? { since: step.started_at } : {}),
    ...(rental ? { cost: rental.cost } : {}),
    ...(progress?.step !== undefined && progress.total !== undefined
      ? { progress: `${progress.step} of ${progress.total}${progress.unit ? ` ${progress.unit}` : ""}` }
      : {}),
  };
}

export function status(config: Config, env: NodeJS.ProcessEnv = process.env): Status {
  const report = steps(config);
  const runnerWorks = isHeld(runnerLockName(config.store));
  const placed: Placed[] = report.assets.flatMap((asset) =>
    asset.runs.flatMap((run) => run.steps.map((step) => ({ asset: asset.id, run, step }))),
  );
  const decisions = inbox(config).groups.flatMap((group) => group.items);
  const batches = [...new Set(placed.map(({ run }) => run.batch))]
    .map((name) =>
      standingOf(
        name,
        placed.filter(({ run }) => run.batch === name),
        decisions.some((item) => item.batch === name),
        runnerWorks,
      ),
    )
    .filter(({ standing }) => standing !== "done")
    .sort((a, b) => STANDING_ORDER.indexOf(a.standing) - STANDING_ORDER.indexOf(b.standing));
  const { rentals } = report;
  return {
    project: config.id,
    store: config.store,
    ...("reason" in report ? { problem: report.reason } : {}),
    runner: { working: runnerWorks, gpu_busy: isHeld(envVar(env, "GPU_LOCK") || GPU_LOCK_NAME) },
    batches,
    running: runnerWorks ? placed.filter(({ step }) => step.state === "running").map(runningStage) : [],
    waiting_for_you: [...decisions.map(decisionOf), ...directionToConfirm(config.store)],
    failed: placed
      .filter(({ step }) => step.state === "failed")
      .map(({ asset, run, step }) => ({
        batch: run.batch,
        asset,
        stage: step.stage,
        error: step.error ?? "",
        next: startOf(run.batch),
      })),
    spend: {
      rentals: rentals.enabled ? "on" : "off",
      spent: rentals.spent,
      ceiling: rentals.ceiling,
      remaining: rentals.remaining,
      agent_cap: agentCapOf(config.store),
      machines_up: rentals.instances
        .filter((instance) => instance.state !== "deleted")
        .map(({ name, batch, gpu_type, state, cost, forgotten }) => ({
          name,
          batch,
          gpu_type,
          state,
          cost,
          forgotten,
        })),
    },
  };
}

const usd = (amount: number) => `$${amount.toFixed(2)}`;
const HEADING_WIDTH = 19;
const row = (heading: string, text: string) => `${heading.padEnd(HEADING_WIDTH)}${text}`;
const firstLine = (text: string) => text.trim().split("\n")[0] ?? "";
const clock = (at: string) => new Date(at).toTimeString().slice(0, 5);

const countsOf = ({ done, failed, total }: JobCounts) =>
  `${done} of ${total} stages done${failed ? `, ${failed} failed` : ""}`;

function batchRows({ name, standing, jobs, reason, next }: BatchStanding): string[] {
  return [
    row(standing, [name, countsOf(jobs), reason].filter(Boolean).join("  ")),
    ...(next ? [row("", `next: ${next}`)] : []),
  ];
}

export function statusLines(found: Status): string[] {
  const { spend } = found;
  const listedElsewhere = new Set<Standing>(["running", "failed", "waiting for you"]);
  const lines = [
    `project ${found.project}`,
    ...(found.problem ? [row("problem", found.problem)] : []),
    ...found.running.map((each) =>
      row(
        "running",
        `${each.batch}  ${each.asset} ${each.stage}, on ${each.on}${each.since ? ` since ${clock(each.since)}` : ""}${each.progress ? `, ${each.progress}` : ""}${each.cost === undefined ? "" : `, ${usd(each.cost)} so far`}`,
      ),
    ),
    ...found.waiting_for_you.map((each) =>
      row("waiting for you", `${each.asset ?? ""}  ${each.what}: ${each.next}`.trim()),
    ),
    ...found.failed.flatMap((each) => [
      row("failed", `${each.batch}  ${each.asset} ${each.stage}: ${firstLine(each.error)}`),
      row("", `next: ${each.next}`),
    ]),
    ...found.batches.filter(({ standing }) => !listedElsewhere.has(standing)).flatMap(batchRows),
    ...found.batches
      .filter(({ standing }) => standing === "failed")
      .map((batch) => row("", `${batch.name}: ${countsOf(batch.jobs)}`)),
    ...spend.machines_up.map((machine) =>
      row(
        machine.forgotten ? "machine forgotten" : "machine up",
        `${machine.name}  ${machine.gpu_type} for ${machine.batch}, ${usd(machine.cost)} so far`,
      ),
    ),
  ];
  if (lines.length === 1) lines.push(row("nothing", "runs, waits or failed"));
  if (found.runner.gpu_busy && found.running.length === 0)
    lines.push(row("gpu", "another program holds this machine's GPU"));
  lines.push(
    row(
      "spend",
      `rentals ${spend.rentals}, ${usd(spend.spent)} spent, ${spend.ceiling === null ? "no ceiling" : `ceiling ${usd(spend.ceiling)}`}, agent cap ${usd(spend.agent_cap)} per run`,
    ),
  );
  return lines;
}
