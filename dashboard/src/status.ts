import { envVar, NAME } from "../../core/src/compat.ts";
import { PREVIEW_STAGE } from "../../core/src/designs.ts";
import { readDirections, waiting as directionWaiting } from "../../core/src/references/direction.ts";
import type { RentalWait } from "../../core/src/rental/schema.ts";
import { agentCapOf } from "../../core/src/rental/settings.ts";
import { GPU_LOCK_NAME, isHeld, runnerLockName } from "../../core/src/runner/lock.ts";
import type { Config } from "./config.ts";
import { IMAGE_REVIEW, type InboxItem, inbox } from "./inbox.ts";
import { steps } from "./steps.ts";

export type Standing =
  | "on hold"
  | "ready to start"
  | "waiting for you"
  | "waiting for an agent"
  | "waiting for a machine"
  | "running"
  | "refused"
  | "stopped"
  | "failed"
  | "done";

export type StageCounts = { done: number; failed: number; total: number };

export type BatchStanding = { name: string; standing: Standing; stages: StageCounts; reason?: string; next?: string };

export type RunningStage = {
  batch: string;
  asset: string;
  stage: string;
  on: string;
  since?: string;
  cost?: number;
  progress?: string;
};

export type Waiting = {
  for: "you" | "an agent";
  what: string;
  batch?: string;
  asset?: string;
  stage?: string;
  round?: string;
  next: string;
};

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
  problems: string[];
  runner: { working: boolean; gpu_busy: boolean };
  batches: BatchStanding[];
  running: RunningStage[];
  waiting: Waiting[];
  failed: FailedStage[];
  spend: {
    rentals: "on" | "off";
    spent: number;
    ceiling: number | null;
    remaining: number | null;
    agent_cap: number | null;
    machines_up: MachineUp[];
    unreadable_records: number;
  };
};

type Report = ReturnType<typeof steps>;
type ReportRun = Report["assets"][number]["runs"][number];
type ReportStep = ReportRun["steps"][number];
type Placed = { asset: string; run: ReportRun; step: ReportStep };

const ON_THE_PAGE = "on the page: no command yet";
const BEHIND_A_RUN = "another run is working: start it when that run ends";

const startOf = (batch: string) => `${NAME} batch run ${batch}`;
const resumeOf = (batch: string) => `${NAME} batch resume ${batch}`;

function latestOfEachStep(asset: Report["assets"][number]): Placed[] {
  const latest = new Map<string, Placed>();
  for (const run of asset.runs) for (const step of run.steps) latest.set(step.id, { asset: asset.id, run, step });
  return [...latest.values()];
}

const stageRowOf = (rows: Placed[], gate: Placed) =>
  rows.find(({ asset, step }) => asset === gate.asset && step.kind === "stage" && step.stage === gate.step.stage);

const isFailedCheck = (rows: Placed[], row: Placed) =>
  row.step.kind === "gate" && row.step.state === "failed" && stageRowOf(rows, row)?.step.state === "done";

const isFailed = (rows: Placed[], row: Placed) =>
  (row.step.kind === "stage" && row.step.state === "failed") || isFailedCheck(rows, row);

function failedStage(rows: Placed[], row: Placed): FailedStage {
  const { asset, run, step } = row;
  return isFailedCheck(rows, row)
    ? {
        batch: run.batch,
        asset,
        stage: step.stage,
        error: step.detail,
        next: `${NAME} batch rerun ${asset} ${step.stage} --set KEY=VALUE`,
      }
    : { batch: run.batch, asset, stage: step.stage, error: step.error || step.detail, next: startOf(run.batch) };
}

function decisionOf({ asset, batch, stage, round, gate }: InboxItem): Waiting {
  const about = { for: "you" as const, ...(batch ? { batch } : {}), asset, round };
  if (stage === PREVIEW_STAGE)
    return { ...about, what: "pick a design", stage, next: `${NAME} gate pick ${asset} ${round} DESIGN` };
  if (stage === IMAGE_REVIEW) return { ...about, what: "review its images", next: ON_THE_PAGE };
  if (gate === "qa")
    return { ...about, what: "pass or fail QA", stage, next: `${NAME} review pass ${asset} ${round} ${stage}` };
  return { ...about, what: "approve or redo", stage, next: `${NAME} review approve ${asset} ${round} ${stage}` };
}

const waitsForAnAgent = (rows: Placed[], row: Placed) =>
  row.step.kind === "gate" &&
  "decides" in row.step &&
  row.step.chip === "waiting-for-you" &&
  stageRowOf(rows, row)?.step.state === "done";

function agentDecisionOf({ asset, run, step }: Placed): Waiting {
  const round = step.round ?? run.round;
  return {
    for: "an agent",
    what: "approve or redo",
    batch: run.batch,
    asset,
    stage: step.stage,
    round,
    next: `${NAME} review approve ${asset} ${round} ${step.stage}`,
  };
}

function directionToConfirm(store: string): Waiting[] {
  try {
    const proposed = directionWaiting(readDirections(store));
    return proposed ? [{ for: "you", what: `confirm direction ${proposed.version}`, next: ON_THE_PAGE }] : [];
  } catch {
    return [];
  }
}

function stageCounts(rows: Placed[], batch: Placed[]): StageCounts {
  const stages = batch.filter(({ step }) => step.kind === "stage");
  const failedChecks = batch.filter((row) => isFailedCheck(rows, row)).length;
  return {
    done: stages.filter(({ step }) => step.state === "done").length - failedChecks,
    failed: stages.filter(({ step }) => step.state === "failed").length + failedChecks,
    total: stages.length,
  };
}

type Stand = Omit<BatchStanding, "name" | "stages">;
type Seen = { rows: Placed[]; waiting: Waiting[]; waits: RentalWait[]; runnerWorks: boolean };

function machineStand(name: string, wait: RentalWait): Stand {
  if (wait.ended !== undefined) return { standing: "refused", reason: wait.ended, next: startOf(name) };
  const asked = `asked ${wait.attempts} ${wait.attempts === 1 ? "time" : "times"} for a ${wait.gpu_type} since ${wait.since}`;
  return {
    standing: "waiting for a machine",
    reason: `${asked}${wait.until ? `, until ${wait.until}` : ""}; nothing is charged while it waits`,
  };
}

function standOf(name: string, run: ReportRun, batch: Placed[], seen: Seen): Stand {
  const { rows, waiting, waits, runnerWorks } = seen;
  const chips = batch.map(({ step }) => step.chip);
  if (run.refusal) return { standing: "refused", reason: run.refusal };
  if (run.stop) return { standing: run.stopAfter ? "on hold" : "stopped", reason: run.stop, next: resumeOf(name) };
  const wait = waits.find((each) => each.batch === name);
  if (wait) return machineStand(name, wait);
  if (chips.includes("running"))
    return runnerWorks
      ? { standing: "running" }
      : { standing: "ready to start", reason: "its runner ended while it ran", next: startOf(name) };
  if (batch.some((row) => isFailed(rows, row))) return { standing: "failed" };
  const decisions = waiting.filter((each) => each.batch === name);
  if (decisions.some((each) => each.for === "you")) return { standing: "waiting for you" };
  if (decisions.length) return { standing: "waiting for an agent" };
  if (batch.some(({ step }) => step.kind === "stage" && step.chip === "queued"))
    return runnerWorks
      ? { standing: "ready to start", reason: BEHIND_A_RUN }
      : { standing: "ready to start", next: startOf(name) };
  const blocked = batch.find(({ step }) => step.chip === "blocked" || step.chip === "waiting-for-you");
  if (blocked)
    return { standing: "on hold", reason: blocked.step.detail, ...(run.stopAfter ? { next: resumeOf(name) } : {}) };
  return { standing: "done" };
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

const STANDING_ORDER: Standing[] = [
  "running",
  "failed",
  "refused",
  "waiting for a machine",
  "waiting for you",
  "waiting for an agent",
  "ready to start",
  "on hold",
  "stopped",
  "done",
];

function agentCap(store: string): { cap: number | null; problems: string[] } {
  try {
    return { cap: agentCapOf(store), problems: [] };
  } catch (error) {
    return { cap: null, problems: [`the rental settings cannot be read: ${(error as Error).message}`] };
  }
}

export function status(config: Config, env: NodeJS.ProcessEnv = process.env): Status {
  const report = steps(config);
  const runnerWorks = isHeld(runnerLockName(config.store));
  const rows = report.assets.flatMap(latestOfEachStep);
  const waiting = [
    ...inbox(config)
      .groups.flatMap((group) => group.items)
      .map(decisionOf),
    ...rows.filter((row) => waitsForAnAgent(rows, row)).map(agentDecisionOf),
    ...directionToConfirm(config.store),
  ];
  const waits = "waits" in report ? report.waits : [];
  const runs = new Map(report.assets.flatMap((asset) => asset.runs).map((run) => [run.batch, run]));
  const batches = [...runs]
    .map(([name, run]): BatchStanding => {
      const batch = rows.filter((row) => row.run.batch === name);
      return {
        name,
        stages: stageCounts(rows, batch),
        ...standOf(name, run, batch, { rows, waiting, waits, runnerWorks }),
      };
    })
    .filter(({ standing }) => standing !== "done")
    .sort((a, b) => STANDING_ORDER.indexOf(a.standing) - STANDING_ORDER.indexOf(b.standing));
  const { rentals } = report;
  const { cap, problems } = agentCap(config.store);
  return {
    project: config.id,
    store: config.store,
    problems: ["reason" in report ? [report.reason] : [], problems].flat(),
    runner: { working: runnerWorks, gpu_busy: isHeld(envVar(env, "GPU_LOCK") || GPU_LOCK_NAME) },
    batches,
    running: runnerWorks ? rows.filter(({ step }) => step.state === "running").map(runningStage) : [],
    waiting,
    failed: rows.filter((row) => isFailed(rows, row)).map((row) => failedStage(rows, row)),
    spend: {
      rentals: rentals.enabled ? "on" : "off",
      spent: rentals.spent,
      ceiling: rentals.ceiling,
      remaining: rentals.remaining,
      agent_cap: cap,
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
      unreadable_records: rentals.unreadable.length,
    },
  };
}

const usd = (amount: number) => `$${amount.toFixed(2)}`;
const HEADING_WIDTH = 22;
const row = (heading: string, text: string) => `${heading.padEnd(HEADING_WIDTH)}${text}`;
const firstLine = (text: string) => text.trim().split("\n")[0] ?? "";

function clock(at: string, now: Date): string {
  const time = new Date(at);
  const hours = time.toTimeString().slice(0, 5);
  return time.toDateString() === now.toDateString() ? hours : `${time.toISOString().slice(0, 10)} ${hours}`;
}

const countsOf = ({ done, failed, total }: StageCounts) =>
  `${done} of ${total} stages done${failed ? `, ${failed} failed` : ""}`;

function batchRows(found: Status, { name, standing, stages, reason, next }: BatchStanding): string[] {
  const failures = found.failed.filter((each) => each.batch === name);
  const nexts = [...new Set([...failures.map((each) => each.next), ...(next ? [next] : [])])];
  return [
    row(standing, [name, countsOf(stages), reason].filter(Boolean).join("  ")),
    ...failures.map((each) => row("", `${each.asset} ${each.stage}: ${firstLine(each.error)}`)),
    ...nexts.map((each) => row("", `next: ${each}`)),
  ];
}

function runningRow(each: RunningStage, now: Date): string {
  const since = each.since ? ` since ${clock(each.since, now)}` : "";
  const progress = each.progress ? `, ${each.progress}` : "";
  const cost = each.cost === undefined ? "" : `, ${usd(each.cost)} so far`;
  return row("running", `${each.batch}  ${each.asset} ${each.stage}, on ${each.on}${since}${progress}${cost}`);
}

export function statusLines(found: Status, now = new Date()): string[] {
  const { spend } = found;
  const shownAbove = (batch: BatchStanding) =>
    (batch.standing === "running" && found.running.some((each) => each.batch === batch.name)) ||
    (batch.standing.startsWith("waiting for") && found.waiting.some((each) => each.batch === batch.name));
  const lines = [
    `project ${found.project}`,
    ...found.problems.map((problem) => row("problem", problem)),
    ...found.running.map((each) => runningRow(each, now)),
    ...found.waiting.map((each) =>
      row(`waiting for ${each.for}`, `${each.asset ?? ""}  ${each.what}: ${each.next}`.trim()),
    ),
    ...found.batches.filter((batch) => !shownAbove(batch)).flatMap((batch) => batchRows(found, batch)),
    ...spend.machines_up.map((machine) =>
      row(
        machine.forgotten ? "machine forgotten" : "machine up",
        `${machine.name}  ${machine.gpu_type} for ${machine.batch}, ${usd(machine.cost)} so far`,
      ),
    ),
    ...(spend.unreadable_records
      ? [row("machine unknown", `${spend.unreadable_records} rental records cannot be read: a machine may still be up`)]
      : []),
  ];
  if (lines.length === 1) lines.push(row("nothing", "runs, waits or failed"));
  if (found.runner.gpu_busy && found.running.length === 0)
    lines.push(row("gpu", "another program holds this machine's GPU"));
  const ceiling = spend.ceiling === null ? "no ceiling" : `ceiling ${usd(spend.ceiling)}`;
  const cap = spend.agent_cap === null ? "agent cap unknown" : `agent cap ${usd(spend.agent_cap)} per run`;
  lines.push(row("spend", `rentals ${spend.rentals}, ${usd(spend.spent)} spent, ${ceiling}, ${cap}`));
  return lines;
}
