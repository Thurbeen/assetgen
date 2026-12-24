import { batchesOnHold, HELD_FOR_RELEASE } from "../../core/src/runner/hold.ts";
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

export type BatchStanding = { name: string; standing: Standing; stages: StageCounts; reason?: string; next?: string };

export type NextStep =
  "release" | "start" | "stop waiting" | "review" | "limits" | "keys" | "rental settings" | "rerun" | "machine";
export type BatchRow = BatchStanding & {
  step?: NextStep;
  later?: string;
  refusal?: RefusedStart;
  failedCheck?: { asset: string; stage: string; count: number };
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

const NEXT_RUN = "It starts with the next run, once this one ends.";
const BEHIND_A_RUN = "another run is working: start it when that run ends";
const IN_THIS_RUN_OR_THE_NEXT = "A run is working. It starts in this run or in the next one.";
const QUEUED_BESIDE_A_RUN = "another run is working: it starts in that run or in the next one";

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

export type RefusalCause = "stopped" | "limit" | "batch limit" | "agent cap" | "no stock" | "key" | "other";
export type RefusedStart = {
  cause: RefusalCause;
  gpu_type: string;
  others: number;
  attempts: number;
  at: string;
  said: string;
  cost?: number;
  mayBeUp?: true;
};

const CAUSES: [RefusalCause, RegExp][] = [
  ["other", /may still be billed/],
  ["stopped", /the wait was stopped|the runner was stopped/],
  ["no stock", /no longer any instances available|does not have the resources|none was free/],
  ["limit", /ceiling/],
  ["agent cap", /may not rent this/],
  ["key", /answered 40[13]\b|\bkey\b|secret/i],
  ["batch limit", /the limit of batch|the batch allows/],
];

export const causeOf = (said: string): RefusalCause => CAUSES.find(([, words]) => words.test(said))?.[0] ?? "other";

type Machine = Report["rentals"]["instances"][number];

function machineLeft(machines: Machine[], instance: string | undefined, said: string): Partial<RefusedStart> {
  const isUp = ({ name, state }: Machine) => state !== "deleted" && (name === instance || said.includes(name));
  if (machines.some(isUp)) return { mayBeUp: true };
  const cost = machines.find(({ name }) => name === instance)?.cost ?? 0;
  return cost > 0 ? { cost } : {};
}

const refusedStart = (
  { gpu_type, fallback_gpus = [], attempts, last_at, instance }: RentalWait,
  said: string,
  machines: Machine[],
): RefusedStart => ({
  cause: causeOf(said),
  gpu_type,
  others: fallback_gpus.length,
  attempts,
  at: last_at,
  said,
  ...machineLeft(machines, instance, said),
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

type Stand = Omit<BatchRow, "name" | "stages">;
type Seen = {
  rows: Placed[];
  waiting: Waiting[];
  waits: RentalWait[];
  machines: Machine[];
  held: Set<string>;
  runnerWorks: boolean;
};

const RUNNER_ENDED = /^the runner ended/;

const startNow = (name: string, runnerWorks: boolean): Omit<Stand, "standing"> =>
  runnerWorks ? { reason: BEHIND_A_RUN, later: NEXT_RUN } : { next: startOf(name), step: "start" };

const queued = (name: string, runnerWorks: boolean): Stand => ({
  standing: "ready to start",
  ...(runnerWorks ? { reason: QUEUED_BESIDE_A_RUN, later: IN_THIS_RUN_OR_THE_NEXT } : startNow(name, false)),
});

function settingFor(refusal: RefusedStart): Omit<Stand, "standing"> {
  if (refusal.mayBeUp) return { refusal, step: "machine" };
  if (refusal.cause === "limit") return { refusal, step: "limits" };
  if (refusal.cause === "key") return { refusal, step: "keys" };
  if (refusal.cause === "agent cap") return { refusal };
  return refusal.said.includes("rentals.") ? { refusal, step: "rental settings" } : { refusal };
}

function releaseNow(run: ReportRun, batch: Placed[], runnerWorks: boolean): Omit<Stand, "standing"> {
  const waitsForTheRun = runnerWorks && (run.state !== "stopped" || batch.some(({ step }) => step.state === "stopped"));
  return waitsForTheRun ? { later: "You can release it once the run that works now ends." } : { step: "release" };
}

function failedStand(name: string, rows: Placed[], failed: Placed[], runnerWorks: boolean): Stand {
  const checks = failed.filter((row) => isFailedCheck(rows, row));
  const [check] = checks;
  const failedCheck = check
    ? { failedCheck: { asset: check.asset, stage: check.step.stage, count: checks.length } }
    : {};
  if (checks.length === failed.length) return { standing: "failed", step: "rerun", ...failedCheck };
  const { step, later } = startNow(name, runnerWorks);
  return { standing: "failed", ...failedCheck, ...(step ? { step } : {}), ...(later ? { later } : {}) };
}

function machineStand(name: string, wait: RentalWait, { machines, runnerWorks }: Seen): Stand {
  const start = startNow(name, runnerWorks);
  const why = [wait.ended, start.reason].filter(Boolean).join("; ");
  if (wait.ended !== undefined)
    return RUNNER_ENDED.test(wait.ended)
      ? { ...queued(name, runnerWorks), reason: why }
      : { ...start, standing: "refused", reason: why, ...settingFor(refusedStart(wait, wait.ended, machines)) };
  const asked = `asked ${wait.attempts} ${wait.attempts === 1 ? "time" : "times"} for a ${wait.gpu_type} since ${wait.since}`;
  return {
    standing: "waiting for a machine",
    step: "stop waiting",
    reason: `${asked}${wait.until ? `, until ${wait.until}` : ""}; nothing is charged while it waits`,
  };
}

function standOf(name: string, run: ReportRun, batch: Placed[], seen: Seen): Stand {
  const { rows, waiting, waits, machines, held, runnerWorks } = seen;
  const chips = batch.map(({ step }) => step.chip);
  if (held.has(name))
    return {
      standing: "on hold",
      reason: [HELD_FOR_RELEASE, run.refusal].filter(Boolean).join("; "),
      next: resumeOf(name),
      ...releaseNow(run, batch, runnerWorks),
    };
  if (run.refusal)
    return {
      standing: "refused",
      reason: run.refusal,
      ...(run.refusal.includes("rentals.") ? { step: "rental settings" as const } : {}),
    };
  if (run.stop)
    return {
      standing: run.stop.startsWith("stopped after") ? "on hold" : "stopped",
      reason: run.stop,
      next: resumeOf(name),
      ...releaseNow(run, batch, runnerWorks),
    };
  const ofBatch = waits.filter((each) => each.batch === name);
  const wait = ofBatch.find((each) => each.ended === undefined) ?? ofBatch[0];
  if (wait) return machineStand(name, wait, seen);
  const machine = machines.find((each) => each.batch === name && each.state === "starting");
  if (machine && runnerWorks) return { standing: "running", reason: `its rented ${machine.gpu_type} is starting` };
  if (chips.includes("running"))
    return runnerWorks
      ? { standing: "running" }
      : { standing: "ready to start", reason: "its runner ended while it ran", next: startOf(name), step: "start" };
  const failed = batch.filter((row) => isFailed(rows, row));
  if (failed.length) return failedStand(name, rows, failed, runnerWorks);
  const decisions = waiting.filter((each) => each.batch === name);
  if (decisions.some((each) => each.for === "you")) return { standing: "waiting for you", step: "review" };
  if (decisions.length) return { standing: "waiting for an agent" };
  if (batch.some(({ step }) => step.kind === "stage" && step.chip === "queued")) return queued(name, runnerWorks);
  const blocked = batch.find(({ step }) => step.chip === "blocked" || step.chip === "waiting-for-you");
  if (blocked)
    return {
      standing: "on hold",
      reason: blocked.step.detail,
      ...(run.stopAfter ? { next: resumeOf(name), ...releaseNow(run, batch, runnerWorks) } : {}),
    };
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

export const heldIn = (report: Report, store: string): Set<string> =>
  "reason" in report ? new Set() : batchesOnHold(store);

export function batchStandings(report: Report, runnerWorks: boolean, held: Set<string>): BatchRow[] {
  const rows = rowsOf(report);
  const waiting = decisionsIn(rows);
  const waits = "waits" in report ? report.waits : [];
  const runs = new Map(report.assets.flatMap((asset) => asset.runs).map((run) => [run.batch, run]));
  return [...runs]
    .map(([name, run]): BatchRow => {
      const batch = rows.filter((row) => row.run.batch === name);
      return {
        name,
        stages: stageCounts(rows, batch),
        ...standOf(name, run, batch, { rows, waiting, waits, machines: report.rentals.instances, held, runnerWorks }),
      };
    })
    .filter(
      ({ name, standing, stages }) =>
        standing !== "done" && (standing === "refused" || held.has(name) || stages.total > 0),
    )
    .sort((a, b) => STANDING_ORDER.indexOf(a.standing) - STANDING_ORDER.indexOf(b.standing));
}
