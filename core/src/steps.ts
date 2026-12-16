import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Check, Review, StageRecord } from "./documents.ts";
import { readFindings } from "./runner/findings.ts";
import { type RecordedEvent, readEvents, readLogTail } from "./runner/journal.ts";
import {
  applyReviews,
  checksNotPassed,
  entryProblems,
  fileWithinRound,
  GATE_NEEDS,
  loadManifests,
  planBatch,
  RANK,
  readReviews,
  type StagePlan,
} from "./runner/plan.ts";
import { PIPELINE, readQueue } from "./runner/queue.ts";
import type { BatchState, Gate } from "./runner/schema.ts";
import { type RentalsReport, rentalsReport } from "./rentals-report.ts";

export type StepState = "queued" | "running" | "done" | "failed";
export type Media = "image" | "model" | "other";
export type StepFile = { name: string; path: string; sha256: string; media: Media };
export type StepDecision = { decision: Review["decision"]; by: string; at: string; comment: string };
export type StepFinding = { id: string; source: string; severity: string; status: string; what: string; at: string };

export type Step = {
  id: string;
  stage: string;
  kind: "stage" | "gate";
  label: string;
  state: StepState;
  detail: string;
  round?: string;
  job_key?: string;
  worker?: string;
  started_at?: string;
  ended_at?: string;
  inputs: StepFile[];
  outputs: StepFile[];
  metrics?: Record<string, unknown>;
  checks: Check[];
  findings: StepFinding[];
  decisions: StepDecision[];
  error?: string;
  log?: string;
};

export type Run = { batch: string; state: BatchState; round: string; refusal?: string; steps: Step[] };
export type AssetSteps = { id: string; kind: string; runs: Run[] };

export type StepsReport =
  | { store: string; runner: true; assets: AssetSteps[]; rentals: RentalsReport }
  | { store: string; runner: false; reason: string; assets: []; rentals: RentalsReport };

const GATE_LABEL: Record<Gate, string> = { checks: "checks", qa: "QA review", owner: "owner approval" };
const GATE_WAITS: Record<Gate, string> = {
  checks: "waits for its checks",
  qa: "waits for a QA review",
  owner: "waits for the owner's approval",
};
const MEDIA: Record<string, Media> = {
  png: "image",
  jpg: "image",
  jpeg: "image",
  webp: "image",
  gif: "image",
  glb: "model",
  gltf: "model",
  obj: "model",
  fbx: "model",
};

export const mediaOf = (file: string): Media => MEDIA[file.split(".").pop()?.toLowerCase() ?? ""] ?? "other";

const fileAt = (asset: string, path: string, sha256: string, name = fileWithinRound(path)): StepFile => ({
  name,
  path: `${asset}/${path}`,
  sha256,
  media: mediaOf(path),
});

type Context = {
  events: RecordedEvent[];
  reviews: Review[];
  findings: ReturnType<typeof readFindings>["findings"];
  notes: Map<StageRecord, string | undefined>;
  store: string;
};

function timesOf(events: RecordedEvent[], jobKey: string | undefined): Pick<Step, "started_at" | "ended_at"> {
  if (!jobKey) return {};
  const mine = events.filter((event) => event.data.job_key === jobKey);
  const start = mine.findLast((event) => event.type === "assetgen.stage.running");
  const end = start && mine.slice(mine.indexOf(start) + 1).findLast((event) => event.type !== "assetgen.stage.running");
  return { ...(start ? { started_at: start.at } : {}), ...(end ? { ended_at: end.at } : {}) };
}

function inputsOf(plan: StagePlan, plans: StagePlan[]): StepFile[] {
  if (plan.kind === "runnable")
    return plan.inputs.map((input) => fileAt(plan.asset, input.file, input.sha256, input.name));
  if (plan.kind !== "done") return [];
  return Object.entries(plan.record.inputs).map(([name, sha256]) => {
    const [need = "", ...rest] = name.split("/");
    const upstream = plans.find((other) => other.stage === need);
    const path =
      upstream?.kind === "done"
        ? Object.keys(upstream.record.outputs).find(
            (candidate) =>
              fileWithinRound(candidate) === rest.join("/") && upstream.record.outputs[candidate] === sha256,
          )
        : undefined;
    return path ? fileAt(plan.asset, path, sha256, name) : { name, path: "", sha256, media: mediaOf(name) };
  });
}

function stageStep(plan: StagePlan, plans: StagePlan[], worker: string, context: Context): Step {
  const base = { id: plan.stage, stage: plan.stage, kind: "stage" as const, label: plan.stage, worker };
  const empty = { inputs: inputsOf(plan, plans), outputs: [], checks: [], findings: [], decisions: [] };
  if (plan.kind === "waiting") return { ...base, ...empty, state: "queued", detail: plan.reason };
  if (plan.kind === "failed") return { ...base, ...empty, state: "failed", detail: "failed", error: plan.error };
  if (plan.kind === "done") {
    const { record, round } = plan;
    const log = readLogTail(context.store, record.job_key);
    return {
      ...base,
      ...empty,
      state: "done",
      detail: record.state,
      round,
      job_key: record.job_key,
      ...timesOf(context.events, record.job_key),
      outputs: Object.entries(record.outputs).map(([path, sha256]) => fileAt(plan.asset, path, sha256)),
      metrics: record.metrics,
      checks: record.checks ?? [],
      ...(log ? { log } : {}),
    };
  }
  const previous = plan.previous;
  const jobKey = previous?.job_key;
  const log = jobKey ? readLogTail(context.store, jobKey) : undefined;
  const known = {
    round: plan.round,
    ...(jobKey ? { job_key: jobKey } : {}),
    ...timesOf(context.events, jobKey),
    ...(log ? { log } : {}),
  };
  if (previous?.state === "failed")
    return { ...base, ...empty, ...known, state: "failed", detail: "failed", error: previous.error ?? "" };
  if (previous?.state === "running") return { ...base, ...empty, ...known, state: "running", detail: "running" };
  return {
    ...base,
    ...empty,
    round: plan.round,
    state: "queued",
    detail: plan.redo ? `redo of ${plan.redo.of}: ${plan.redo.comment}` : "ready to run",
  };
}

function gateStep(plan: StagePlan, gate: Gate, context: Context): Step {
  const base = {
    id: `${plan.stage}.gate`,
    stage: plan.stage,
    kind: "gate" as const,
    label: GATE_LABEL[gate],
    inputs: [],
    outputs: [],
  };
  if (plan.kind !== "done")
    return { ...base, checks: [], findings: [], decisions: [], state: "queued", detail: `waits for ${plan.stage}` };
  const { record, round } = plan;
  const about = (entry: { asset?: string; round: string; stage: string }) =>
    entry.asset === plan.asset && entry.round === round && entry.stage === plan.stage;
  const decisions = context.reviews
    .filter(about)
    .map(({ decision, by, at, comment }) => ({ decision, by, at, comment }));
  const findings = context.findings
    .filter(about)
    .map(({ id, source, severity, status, what, at }) => ({ id, source, severity, status, what, at }));
  const checkedAt = context.events.findLast(
    (event) => event.type === "assetgen.stage.checked" && event.data.job_key === record.job_key,
  )?.at;
  const endedAt = decisions.at(-1)?.at ?? checkedAt;
  const note = context.notes.get(record);
  const withNote = (detail: string) => (note ? `${detail}; ${note}` : detail);
  const failedChecks = checksNotPassed(record);
  const shared = {
    ...base,
    round,
    checks: record.checks ?? [],
    findings,
    decisions,
    ...(endedAt ? { ended_at: endedAt } : {}),
  };
  if (record.state === "redo")
    return { ...shared, state: "failed", detail: withNote(`redo requested: ${decisions.at(-1)?.comment ?? ""}`) };
  if (failedChecks.length && RANK[record.state] < RANK.checked)
    return { ...shared, state: "failed", detail: withNote(`a check did not pass: ${failedChecks.join("; ")}`) };
  if (RANK[record.state] >= RANK[GATE_NEEDS[gate]]) return { ...shared, state: "done", detail: withNote(record.state) };
  return { ...shared, state: "queued", detail: withNote(GATE_WAITS[gate]) };
}

export function stepsReport(store: string, now = Date.now()): StepsReport {
  const rentals = rentalsReport(store, now);
  if (!existsSync(join(store, PIPELINE, "store.json")))
    return {
      store,
      runner: false,
      reason: `${store} is not a runner store: it holds no ${PIPELINE}/store.json`,
      assets: [],
      rentals,
    };
  const entries = readQueue(store);
  const refusals = new Map(entries.map((entry) => [entry, entryProblems(store, entry.batch).join("; ")]));
  const manifests = loadManifests(
    store,
    entries.filter((entry) => !refusals.get(entry)),
  );
  const reviews = readReviews(store);
  const { decisions } = applyReviews(store, manifests, reviews);
  const context: Context = {
    store,
    events: readEvents(store),
    reviews,
    findings: readFindings(store).findings,
    notes: new Map([...decisions].map(([record, decision]) => [record, decision.note])),
  };
  const assets = new Map<string, AssetSteps>();
  for (const entry of entries) {
    const { batch } = entry;
    const refusal = refusals.get(entry);
    const plans = refusal ? [] : planBatch(batch, manifests, decisions);
    for (const spec of batch.assets) {
      const mine = plans.filter((plan) => plan.asset === spec.id);
      const steps = batch.stages.flatMap((definition) => {
        const plan = mine.find((candidate) => candidate.stage === definition.stage);
        return plan
          ? [stageStep(plan, mine, definition.worker, context), gateStep(plan, definition.gate, context)]
          : [];
      });
      const asset = assets.get(spec.id) ?? { id: spec.id, kind: spec.kind, runs: [] };
      asset.runs.push({
        batch: batch.name,
        state: refusal ? "refused" : entry.state,
        round: batch.round,
        ...(refusal ? { refusal } : {}),
        steps,
      });
      assets.set(spec.id, asset);
    }
  }
  return { store, runner: true, assets: [...assets.values()], rentals };
}
