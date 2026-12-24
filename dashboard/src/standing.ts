import { NAME } from "../../core/src/compat.ts";
import { PREVIEW_STAGE } from "../../core/src/designs.ts";
import type { RentalWait } from "../../core/src/rental/schema.ts";
import type { steps } from "./steps.ts";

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

export type BatchStanding = {
  name: string;
  standing: Standing;
  stages: StageCounts;
  reason?: string;
  next?: string;
  refusal?: RefusedStart;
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

type Report = ReturnType<typeof steps>;
type ReportRun = Report["assets"][number]["runs"][number];
type ReportStep = ReportRun["steps"][number];
export type Placed = { asset: string; run: ReportRun; step: ReportStep };

const BEHIND_A_RUN = "another run is working: start it when that run ends";

export const startOf = (batch: string) => `${NAME} batch run ${batch}`;
const resumeOf = (batch: string) => `${NAME} batch resume ${batch}`;

function latestOfEachStep(asset: Report["assets"][number]): Placed[] {
  const latest = new Map<string, Placed>();
  for (const run of asset.runs)
    for (const step of run.steps)
      if (latest.get(step.id)?.step.state !== "running") latest.set(step.id, { asset: asset.id, run, step });
  return [...latest.values()];
}

const stageRowOf = (rows: Placed[], gate: Placed) =>
  rows.find(({ asset, step }) => asset === gate.asset && step.kind === "stage" && step.stage === gate.step.stage);

export const isFailedCheck = (rows: Placed[], row: Placed) =>
  row.step.kind === "gate" && row.step.state === "failed" && stageRowOf(rows, row)?.step.state === "done";

export const isFailed = (rows: Placed[], row: Placed) =>
  (row.step.kind === "stage" && row.step.state === "failed") || isFailedCheck(rows, row);

const waitsForADecision = (rows: Placed[], row: Placed) =>
  row.step.kind === "gate" &&
  row.step.gate !== "checks" &&
  (row.step.chip === "waiting-for-you" || row.step.chip === "queued") &&
  stageRowOf(rows, row)?.step.state === "done";

function decisionOf({ asset, run, step }: Placed): Waiting {
  const { stage } = step;
  const round = step.round ?? run.round;
  const decider = "decides" in step ? ("an agent" as const) : ("you" as const);
  const about = { for: decider, batch: run.batch, asset, round, stage };
  if (stage === PREVIEW_STAGE)
    return { ...about, what: "pick a design", next: `${NAME} gate pick ${asset} ${round} DESIGN` };
  if (step.gate === "qa")
    return { ...about, what: "pass or fail QA", next: `${NAME} review pass ${asset} ${round} ${stage}` };
  return { ...about, what: "approve or redo", next: `${NAME} review approve ${asset} ${round} ${stage}` };
}

export type RefusalCause = "stopped" | "limit" | "no stock" | "key" | "other";
export type RefusedStart = {
  cause: RefusalCause;
  gpu_type: string;
  others: number;
  attempts: number;
  at: string;
  said: string;
};

const CAUSES: [RefusalCause, RegExp][] = [
  ["stopped", /the wait was stopped|the runner was stopped/],
  ["no stock", /no longer any instances available|does not have the resources|none was free/],
  ["limit", /ceiling|the limit of batch|the batch allows/],
  ["key", /answered 40[13]\b|\bkey\b|secret/i],
];

export const causeOf = (said: string): RefusalCause => CAUSES.find(([, words]) => words.test(said))?.[0] ?? "other";

const refusedStart = ({ gpu_type, fallback_gpus = [], attempts, last_at }: RentalWait, said: string): RefusedStart => ({
  cause: causeOf(said),
  gpu_type,
  others: fallback_gpus.length,
  attempts,
  at: last_at,
  said,
});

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

const RUNNER_ENDED = /^the runner ended/;

function machineStand(name: string, wait: RentalWait, runnerWorks: boolean): Stand {
  const start = runnerWorks ? { reason: BEHIND_A_RUN } : { next: startOf(name) };
  const why = [wait.ended, start.reason].filter(Boolean).join("; ");
  if (wait.ended !== undefined)
    return RUNNER_ENDED.test(wait.ended)
      ? { ...start, standing: "ready to start", reason: why }
      : { ...start, standing: "refused", reason: why, refusal: refusedStart(wait, wait.ended) };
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
  if (run.stop)
    return {
      standing: run.stop.startsWith("stopped after") ? "on hold" : "stopped",
      reason: run.stop,
      next: resumeOf(name),
    };
  const ofBatch = waits.filter((each) => each.batch === name);
  const wait = ofBatch.find((each) => each.ended === undefined) ?? ofBatch[0];
  if (wait) return machineStand(name, wait, runnerWorks);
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

export const rowsOf = (report: Report): Placed[] => report.assets.flatMap(latestOfEachStep);

export const decisionsIn = (rows: Placed[]): Waiting[] =>
  rows.filter((row) => waitsForADecision(rows, row)).map(decisionOf);

export function batchStandings(report: Report, runnerWorks: boolean): BatchStanding[] {
  const rows = rowsOf(report);
  const waiting = decisionsIn(rows);
  const waits = "waits" in report ? report.waits : [];
  const runs = new Map(report.assets.flatMap((asset) => asset.runs).map((run) => [run.batch, run]));
  return [...runs]
    .map(([name, run]): BatchStanding => {
      const batch = rows.filter((row) => row.run.batch === name);
      return {
        name,
        stages: stageCounts(rows, batch),
        ...standOf(name, run, batch, { rows, waiting, waits, runnerWorks }),
      };
    })
    .sort((a, b) => STANDING_ORDER.indexOf(a.standing) - STANDING_ORDER.indexOf(b.standing));
}
