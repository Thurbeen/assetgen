import { type Dirent, existsSync, globSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { type Approval, parseBatchManifest } from "./documents.ts";
import { typeOfStage } from "./result-type.ts";
import type { NotAsked } from "./review-asks.ts";
import type { BatchState } from "./runner/schema.ts";
import {
  type AssetSteps,
  mediaOf,
  type Run,
  type Step,
  type StepDecision,
  type StepFile,
  type StepFinding,
  type StepState,
} from "./steps.ts";
import { latestDecisions, listAssets, readApprovals, readManifest } from "./store.ts";
import { isUndecidedGate } from "./undecided.ts";

export type LiveSources = { findings?: string | undefined; reviewed?: string | undefined };

type StageRecord = {
  status?: string;
  metrics?: Record<string, unknown>;
  seconds?: number;
  finished?: string;
  started_at?: string;
  ended_at?: string;
};
type QaFinding = {
  id?: string;
  asset?: string;
  round?: string;
  severity?: string;
  status?: string;
  what?: string;
  queued_as?: string;
};
type Batch = { name: string; round: string; assets: { id: string; kind: string; views?: string[] }[] };
type Sources = {
  store: string;
  batches: Batch[];
  logs: string[];
  findings: QaFinding[];
  reviewed: Set<string>;
  approvals: Map<string, Approval>;
};

const STAGE_ORDER = ["concept", "views", "cutout", "shape", "game"];
const LOG_TAIL_BYTES = 16 * 1024;
const CLOSED = new Set(["closed", "accepted"]);
const key = (asset: string, round: string) => `${asset}\u0000${round}`;

function readOr<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

const listOf = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);

function tail(path: string): string | undefined {
  try {
    const bytes = readFileSync(path);
    return bytes.subarray(Math.max(0, bytes.length - LOG_TAIL_BYTES)).toString("utf8");
  } catch {
    return undefined;
  }
}

function mtimeOf(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function folderEntries(path: string): Dirent[] {
  try {
    return readdirSync(path, { withFileTypes: true });
  } catch {
    return [];
  }
}

const fileNames = (path: string) => folderEntries(path).map((entry) => entry.name);

const textOf = (value: unknown) => (typeof value === "string" ? value : undefined);

function textFields(record: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(record).flatMap(([field, value]) => (typeof value === "string" ? [[field, value]] : [])),
  );
}

function instant(value: unknown): number | undefined {
  const text = textOf(value);
  if (!text) return undefined;
  const time = Date.parse(text);
  return Number.isFinite(time) ? time : undefined;
}

function timesOf(record: StageRecord): { started?: number; ended?: number } {
  const ended = instant(record.ended_at) ?? instant(record.finished);
  const started =
    instant(record.started_at) ??
    (ended !== undefined && typeof record.seconds === "number"
      ? instant(new Date(ended - record.seconds * 1000).toJSON() ?? undefined)
      : undefined);
  return {
    ...(started !== undefined ? { started } : {}),
    ...(ended !== undefined && (started === undefined || ended >= started) ? { ended } : {}),
  };
}

function readBatches(store: string): Batch[] {
  const dir = join(store, "_pipeline", "manifests");
  return fileNames(dir)
    .filter((file) => file.endsWith(".json"))
    .sort()
    .flatMap((file) => {
      try {
        const manifest = parseBatchManifest(readOr(join(dir, file), null), join(dir, file));
        return [{ name: basename(file, ".json"), round: manifest.round, assets: manifest.assets }];
      } catch {
        return [];
      }
    });
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function sources(store: string, given: LiveSources): Sources {
  const batches = readBatches(store);
  const logsDir = join(store, "_pipeline", "logs");
  const logs = fileNames(logsDir);
  const reviewed = given.reviewed
    ? globSync(given.reviewed).flatMap((file) => listOf<unknown>(readOr(file, [])).filter(isObject))
    : [];
  let approvals = new Map<string, Approval>();
  try {
    approvals = latestDecisions(readApprovals(store));
  } catch {}
  return {
    store,
    batches,
    logs,
    findings: given.findings ? listOf<unknown>(readOr(given.findings, [])).filter(isObject).map(textFields) : [],
    reviewed: new Set(reviewed.map((entry) => key(textOf(entry.asset) ?? "", textOf(entry.round) ?? ""))),
    approvals,
  };
}

function logOf(context: Sources, batch: Batch | undefined, asset: string, round: string, stage: string) {
  const own = tail(join(context.store, asset, "work", round, `${stage}.log`));
  if (own) return own;
  const logs = join(context.store, "_pipeline", "logs");
  const chunks = context.logs
    .filter((name) => name.startsWith(`batch-${round}-${stage}-`) && name.endsWith(".log"))
    .sort((a, b) => mtimeOf(join(logs, b)) - mtimeOf(join(logs, a)));
  const chosen = chunks[0] ?? (batch ? `${batch.name}.log` : undefined);
  return chosen ? tail(join(logs, chosen)) : undefined;
}

function stageStep(
  context: Sources,
  batch: Batch | undefined,
  asset: string,
  round: string,
  stage: string,
  record: StageRecord,
  outputs: StepFile[],
  batchEndedAt: number | undefined,
): Step {
  const { started, ended } = timesOf(record);
  const startedAt = instant(record.started_at);
  const endedAt = instant(record.ended_at);
  const runningNow = startedAt !== undefined && (endedAt === undefined || endedAt < startedAt);
  const error = isObject(record.metrics) && typeof record.metrics.error === "string" ? record.metrics.error : undefined;
  const [state, detail]: [StepState, string] =
    record.status === "failed"
      ? ["failed", "failed"]
      : runningNow && batchEndedAt !== undefined && batchEndedAt >= (startedAt ?? 0)
        ? ["failed", "started, and its batch ended with no result recorded"]
        : runningNow
          ? ["running", "running"]
          : record.status === "done"
            ? ["done", "done"]
            : record.status === "stale"
              ? ["queued", "stale: its params changed after it ran"]
              : ["queued", batch ? `queued in batch ${batch.name}` : "pending"];
  const log = state === "running" || state === "failed" ? logOf(context, batch, asset, round, stage) : undefined;
  const metrics = isObject(record.metrics) && Object.keys(record.metrics).length ? record.metrics : undefined;
  return {
    id: stage,
    stage,
    kind: "stage",
    label: stage,
    state,
    detail,
    round,
    ...(started !== undefined ? { started_at: new Date(started).toISOString() } : {}),
    ...(ended !== undefined && !runningNow ? { ended_at: new Date(ended).toISOString() } : {}),
    inputs: [],
    outputs,
    ...(metrics && !error ? { metrics } : {}),
    checks: [],
    findings: [],
    decisions: [],
    ...(error ? { error } : {}),
    ...(log ? { log } : {}),
  };
}

function gateBase(stage: string, round: string, gate: "qa" | "owner") {
  return {
    id: gate === "qa" ? `${stage}.qa` : `${stage}.gate`,
    stage,
    kind: "gate" as const,
    label: gate === "qa" ? "QA review" : "owner approval",
    gate,
    round,
    inputs: [],
    outputs: [],
    checks: [],
  };
}

function qaGate(context: Sources, asset: string, round: string, stage: string, drawn: boolean): Step {
  const mine = context.findings.filter((f) => f.asset === asset && f.round === round);
  const findings: StepFinding[] = mine.map((f) => ({
    id: f.id ?? "",
    source: "QA agent",
    severity: f.severity ?? "",
    status: CLOSED.has(f.status ?? "") ? (f.status ?? "") : "open",
    what: f.what ?? "",
    at: "",
  }));
  const open = findings.filter((f) => f.status === "open").length;
  const reviewed = context.reviewed.has(key(asset, round)) || findings.length > 0;
  const [state, detail]: [StepState, string] = open
    ? ["failed", `${open} open ${open === 1 ? "finding" : "findings"} from the QA agent`]
    : !drawn
      ? ["queued", `waits for ${stage}`]
      : reviewed
        ? ["done", "reviewed by the QA agent"]
        : ["queued", "waits for a QA review"];
  return { ...gateBase(stage, round, "qa"), state, detail, findings, decisions: [] };
}

function ownerGate(context: Sources, asset: string, round: string, stage: string, drawn: boolean): Step {
  const entry = context.approvals.get(key(asset, round));
  const decisions: StepDecision[] = entry
    ? [
        {
          decision: entry.decision === "approved" ? "approved" : "redo",
          by: "owner",
          at: entry.at,
          comment: entry.comment,
        },
      ]
    : [];
  const [state, detail]: [StepState, string] = !drawn
    ? ["queued", `waits for ${stage}`]
    : entry?.decision === "approved"
      ? ["done", `approved: ${entry.views.join(", ")}`]
      : entry
        ? ["failed", `changes asked: ${entry.comment}`]
        : ["queued", "waits for the owner's approval"];
  return {
    ...gateBase(stage, round, "owner"),
    state,
    detail,
    findings: [],
    decisions,
    ...(entry ? { ended_at: entry.at } : {}),
  };
}

function manifestOutputs(store: string, asset: string): Map<string, StepFile[]> {
  const outputs = new Map<string, StepFile[]>();
  if (!existsSync(join(store, asset, "manifest.json"))) return outputs;
  try {
    const stored = readManifest(store, asset);
    if (stored.contract !== "v1") return outputs;
    for (const [round, { stages }] of Object.entries(stored.manifest.rounds))
      for (const [stage, record] of Object.entries(stages).filter(
        ([, record]) => record.status !== "pending" || Object.keys(record.files).length,
      ))
        outputs.set(
          key(round, stage),
          Object.entries(record.files).map(([path, sha256]) => ({
            name: basename(path),
            path: `${asset}/${path}`,
            sha256,
            media: mediaOf(path),
          })),
        );
  } catch {}
  return outputs;
}

function workRounds(store: string, asset: string): string[] {
  const work = join(store, asset, "work");
  return folderEntries(work)
    .filter((entry) => entry.isDirectory() && existsSync(join(work, entry.name, "asset.json")))
    .map((entry) => entry.name);
}

function runOf(
  context: Sources,
  asset: string,
  round: string,
  batch: Batch | undefined,
  outputs: Map<string, StepFile[]>,
): Run {
  const work = readOr<unknown>(join(context.store, asset, "work", round, "asset.json"), {});
  const records: Record<string, StageRecord> =
    isObject(work) && isObject(work.stages)
      ? (Object.fromEntries(Object.entries(work.stages).filter(([, record]) => isObject(record))) as Record<
          string,
          StageRecord
        >)
      : {};
  const planned = batch?.assets.find((a) => a.id === asset);
  const named = new Set([
    ...Object.entries(records)
      .filter(([, record]) => record.status !== "pending" || record.started_at)
      .map(([stage]) => stage),
    ...[...outputs.keys()].filter((k) => k.startsWith(`${round}\u0000`)).map((k) => k.slice(round.length + 1)),
    "concept",
    ...(planned?.views?.length ? ["views"] : []),
  ]);
  const stages = STAGE_ORDER.filter((stage) => named.has(stage));
  const done = batch && context.logs.includes(`${batch.name}.done`) ? `${batch.name}.done` : undefined;
  const batchEndedAt = done ? mtimeOf(join(context.store, "_pipeline", "logs", done)) : undefined;
  const steps = stages.map((stage) =>
    stageStep(
      context,
      batch,
      asset,
      round,
      stage,
      records[stage] ?? (outputs.has(key(round, stage)) ? { status: "done" } : {}),
      outputs.get(key(round, stage)) ?? [],
      batchEndedAt,
    ),
  );
  const redrawOf = context.findings.find(
    (f) => f.asset === asset && f.queued_as && (f.queued_as === round || f.queued_as === batch?.name),
  );
  if (redrawOf && steps[0])
    steps[0] = { ...steps[0], detail: `${steps[0].detail}; redraw for ${redrawOf.id}: ${redrawOf.what ?? ""}` };
  const last = stages.at(-1) ?? "concept";
  const drawn = steps.length > 0 && steps.every((step) => step.state === "done");
  steps.push(qaGate(context, asset, round, last, drawn), ownerGate(context, asset, round, last, drawn));
  const state: BatchState = steps.some((step) => step.state === "running")
    ? "running"
    : steps.some((step) => step.kind === "stage" && step.state === "failed")
      ? "failed"
      : steps.every((step) => step.kind === "gate" || step.state === "done")
        ? "done"
        : "queued";
  return { batch: batch?.name ?? round, state, round, batch_cost: 0, steps };
}

const latestIn = (steps: Step[]) =>
  Math.max(0, ...steps.flatMap((step) => [step.started_at, step.ended_at]).map((t) => instant(t) ?? 0));

const latestOf = ({ steps }: Run) => latestIn(steps);
const drawnAt = ({ steps }: Run) => latestIn(steps.filter(({ kind }) => kind === "stage"));

const isDrawn = (run: Run) => run.steps.every((step) => step.kind === "gate" || step.state === "done");

function notAskedIn(runs: Run[], at: number): NotAsked | undefined {
  const typeOf = (run: Run) => typeOfStage(run.steps, run.steps.at(-1)?.stage ?? "");
  const type = typeOf(runs[at] as Run);
  const isApprovedIn3d = (run: Run) => typeOf(run) === "3d" && run.steps.at(-1)?.state === "done";
  const covering = type === "2d" ? runs.findIndex((run, index) => index > at && isApprovedIn3d(run)) : -1;
  if (covering > 0)
    return { version: at + 1, by: covering + 1, why: `covered by the 3D approval of Version ${covering + 1}` };
  const newest = runs.findLastIndex((run) => typeOf(run) === type && isDrawn(run));
  return newest > at ? { version: at + 1, by: newest + 1, why: `replaced by Version ${newest + 1}` } : undefined;
}

function withWhatReviewAsks(runs: Run[]): Run[] {
  const versions = runs.toSorted((a, b) => drawnAt(a) - drawnAt(b));
  return runs.map((run) => ({
    ...run,
    steps: run.steps.map((step) => {
      const notAsked = isUndecidedGate(run.steps, step) ? notAskedIn(versions, versions.indexOf(run)) : undefined;
      return notAsked ? { ...step, notAsked, detail: notAsked.why } : step;
    }),
  }));
}

export function hasLiveAssets(store: string): boolean {
  return existsSync(join(store, "_pipeline", "manifests")) || listAssets(store).length > 0;
}

export function liveSteps(store: string, given: LiveSources = {}): AssetSteps[] {
  const context = sources(store, given);
  const kinds = new Map(context.batches.flatMap((batch) => batch.assets.map((a) => [a.id, a.kind] as const)));
  const ids = new Set([...listAssets(store), ...kinds.keys()]);
  const assets = [...ids].map((id) => {
    const outputs = manifestOutputs(store, id);
    const batchOf = new Map(
      context.batches.filter((batch) => batch.assets.some((a) => a.id === id)).map((batch) => [batch.round, batch]),
    );
    const rounds = new Set([
      ...batchOf.keys(),
      ...workRounds(store, id),
      ...[...outputs.keys()].map((k) => k.split("\u0000")[0] ?? ""),
    ]);
    const runs = [...rounds].map((round) => runOf(context, id, round, batchOf.get(round), outputs));
    runs.sort((a, b) => latestOf(a) - latestOf(b));
    return { id, kind: kinds.get(id) ?? "", runs: withWhatReviewAsks(runs) };
  });
  const latest = (asset: AssetSteps) => Math.max(0, ...asset.runs.map(latestOf));
  return assets.sort((a, b) => latest(b) - latest(a) || a.id.localeCompare(b.id));
}
