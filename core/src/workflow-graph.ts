import { isNotContinued } from "./review-asks.ts";
import type { AssetSteps, Run, Step, StepsReport } from "./steps.ts";
import { waitsForAPerson } from "./undecided.ts";
import { positionsOf, stageAfterPreviews, type WorkflowSpec } from "./workflow.ts";

export type NodeKind = "stage" | "user gate" | "rented batch";
export type NodeState = "queued" | "running" | "waiting-for-you" | "blocked" | "done" | "failed";
export type NodeCounts = Record<NodeState, number>;
export type GraphAsset = {
  asset: string;
  kind: string;
  batch: string;
  round: string;
  stage: string;
  state: NodeState;
  detail: string;
  ready: boolean;
  percent?: number;
  ahead?: number;
};
export type GraphNode = {
  id: string;
  label: string;
  kind: NodeKind;
  runs: "local" | "rental";
  lane: string | null;
  stage?: string;
  gate?: string;
  rank: number;
  planned: boolean;
  counts: NodeCounts;
  blocked: string[];
  assets: GraphAsset[];
  percent?: number;
  slots?: number;
  silent_since?: string;
};
export type GraphEdge = { from: string; to: string };
export type WorkflowGraph = { nodes: GraphNode[]; edges: GraphEdge[] };

export const STATE_ORDER: NodeState[] = ["failed", "waiting-for-you", "running", "queued", "blocked", "done"];
export const RENTALS_OFF = "rentals off";

const stageStep = (run: Run, stage: string) => run.steps.find((step) => step.kind === "stage" && step.stage === stage);
const gateSteps = (run: Run, stage: string) => run.steps.filter((step) => step.kind === "gate" && step.stage === stage);

export function needsOf(run: Run, step: Step): string[] {
  if (step.needs) return step.needs;
  const stages = run.steps.filter((other) => other.kind === "stage");
  const previous = stages[stages.indexOf(step) - 1];
  return previous ? [previous.stage] : [];
}

const settled = (run: Run, stage: string) =>
  stageStep(run, stage)?.state === "done" && gateSteps(run, stage).every((gate) => gate.state === "done");

function stageState(run: Run, step: Step): NodeState {
  if (step.state === "done") return "done";
  if (step.state === "failed") return "failed";
  if (step.state === "running") return "running";
  if (step.state === "stopped") return "blocked";
  return needsOf(run, step).every((need) => settled(run, need)) ? "queued" : "blocked";
}

function gateState(run: Run, step: Step): NodeState {
  if (step.state === "done") return "done";
  if (step.state === "failed") return "failed";
  if (step.state === "stopped") return "blocked";
  if (stageStep(run, step.stage)?.state !== "done") return "blocked";
  if (step.notAsked) return "blocked";
  return step.gate === "owner" ? "waiting-for-you" : "queued";
}

const RUN_ENDED: Partial<Record<Run["state"], NodeState>> = { refused: "failed", stopped: "blocked" };

export function stepChip(run: Run, step: Step): NodeState {
  const ended = step.state === "done" ? undefined : RUN_ENDED[run.state];
  return ended ?? (step.kind === "gate" ? gateState(run, step) : stageState(run, step));
}

export const noStates = (): NodeCounts => ({
  queued: 0,
  running: 0,
  "waiting-for-you": 0,
  blocked: 0,
  done: 0,
  failed: 0,
});

export function assetChip(asset: AssetSteps): NodeState | undefined {
  if (asset.runs.some((run) => run.steps.some((step) => waitsForAPerson(run, step)))) return "waiting-for-you";
  const run =
    asset.runs.find((candidate) => candidate.steps.some((step) => step.state === "running")) ?? asset.runs.at(-1);
  const chips = run ? run.steps.map((step) => stepChip(run, step)) : [];
  return STATE_ORDER.find((state) => chips.includes(state));
}

export const neverRan = (asset: AssetSteps) =>
  asset.runs.every(
    (run) => !RUN_ENDED[run.state] && run.steps.every((step) => step.state === "queued" && !step.started_at),
  );

export function assetStates(assets: AssetSteps[]): NodeCounts {
  const counts = noStates();
  for (const asset of assets) {
    const chip = assetChip(asset);
    if (chip) counts[chip] += 1;
  }
  return counts;
}

export function stepReason(run: Run, step: Step): string {
  if (step.state === "done" || !RUN_ENDED[run.state]) return step.detail;
  if (run.state === "refused") return run.refusal ?? "batch refused";
  return run.steps.find((other) => other.state === "stopped")?.detail ?? run.stop ?? "batch stopped";
}

export const keptRunThatWaits = ({ runs }: Pick<AssetSteps, "runs">, stage: string) =>
  runs.find((run) => gateSteps(run, stage).some((gate) => gate.askedAsKept));

export const latestRun = (asset: AssetSteps, stage: string) =>
  asset.runs.find((run) => stageStep(run, stage)?.state === "running") ??
  asset.runs.findLast((run) => stageStep(run, stage));

function placed(
  assets: AssetSteps[],
  stages: string[],
  pick: (run: Run, stage: string) => Step | undefined,
  runOf = latestRun,
) {
  return assets
    .flatMap((asset) =>
      stages.flatMap((stage) => {
        const run = runOf(asset, stage);
        const step = run && pick(run, stage);
        return run && step && (!step.notAsked || isNotContinued(step.notAsked)) ? [{ asset, run, step }] : [];
      }),
    )
    .map(({ asset, run, step }) => ({
      asset,
      run,
      step,
      state: stepChip(run, step),
      detail: stepReason(run, step),
      ready: step.kind === "stage" && stageState(run, step) === "queued",
    }));
}

function percentOf(step: Step): number | undefined {
  const { step: done, total } = step.progress ?? {};
  return step.state === "running" && done !== undefined && total
    ? Math.min(100, Math.round((done / total) * 100))
    : undefined;
}

export function silentSince(steps: Step[]): { silent_since?: string } {
  const [earliest] = steps
    .flatMap(({ state, progress }) => (state === "running" && progress?.silent_since ? [progress.silent_since] : []))
    .sort();
  return earliest === undefined ? {} : { silent_since: earliest };
}

const percentField = (percent: number | undefined) => (percent === undefined ? {} : { percent });

const mean = (values: number[]) =>
  values.length ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length) : undefined;

export const meanPercent = (steps: Step[]) => mean(steps.map(percentOf).filter((percent) => percent !== undefined));

const aheadField = (state: NodeState, step: Step) =>
  state === "queued" && step.ahead !== undefined ? { ahead: step.ahead } : {};

function slotsField(found: ReturnType<typeof placed>): { slots?: number } {
  const slots = found.flatMap(({ step }) => (step.slots === undefined ? [] : [step.slots]));
  return slots.length ? { slots: Math.max(...slots) } : {};
}

function describe(
  found: ReturnType<typeof placed>,
): Pick<GraphNode, "counts" | "blocked" | "assets" | "percent" | "slots" | "silent_since"> {
  const counts: NodeCounts = {
    queued: 0,
    running: 0,
    "waiting-for-you": 0,
    blocked: 0,
    done: 0,
    failed: 0,
  };
  for (const { state } of found) counts[state]++;
  const blocked = [...new Set(found.filter(({ state }) => state === "blocked").map(({ detail }) => detail))];
  const assets = found
    .map(
      ({ asset, run, step, state, detail, ready }): GraphAsset => ({
        asset: asset.id,
        kind: asset.kind,
        batch: run.batch,
        round: run.round,
        stage: step.stage,
        state,
        detail,
        ready,
        ...percentField(percentOf(step)),
        ...aheadField(state, step),
      }),
    )
    .sort((a, b) => STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state) || a.asset.localeCompare(b.asset));
  const percent = mean(assets.flatMap((asset) => (asset.percent === undefined ? [] : [asset.percent])));
  return {
    counts,
    blocked,
    assets,
    ...percentField(percent),
    ...slotsField(found),
    ...silentSince(found.map(({ step }) => step)),
  };
}

function stagesUsed(report: StepsReport): string[] {
  const seen = new Set<string>();
  for (const asset of report.assets)
    for (const run of asset.runs) for (const step of run.steps) if (step.kind === "stage") seen.add(step.stage);
  return [...seen];
}

export function flow(report: StepsReport): GraphEdge[] {
  const edges = new Map<string, GraphEdge>();
  for (const asset of report.assets)
    for (const run of asset.runs)
      for (const step of run.steps.filter((candidate) => candidate.kind === "stage"))
        for (const need of needsOf(run, step)) edges.set(`${need}>${step.stage}`, { from: need, to: step.stage });
  return [...edges.values()];
}

export function ranks(ids: string[], edges: GraphEdge[]): Map<string, number> {
  const rank = new Map<string, number>();
  const visiting = new Set<string>();
  const of = (id: string): number => {
    const known = rank.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const value = Math.max(-1, ...edges.filter((edge) => edge.to === id).map((edge) => of(edge.from))) + 1;
    visiting.delete(id);
    rank.set(id, value);
    return value;
  };
  for (const id of ids) of(id);
  return rank;
}

export function workflowGraph(report: StepsReport, spec: WorkflowSpec): WorkflowGraph {
  const used = stagesUsed(report);
  const pipeline = [...new Set([...spec.lanes.flatMap((lane) => lane.stages), ...used])];
  const laneOf = (stage: string) => spec.lanes.find((lane) => lane.stages.includes(stage));
  const stageEdges = flow(report);
  pipeline.forEach((stage, at) => {
    const before = pipeline[at - 1];
    if (!used.includes(stage) && before !== undefined) stageEdges.push({ from: before, to: stage });
  });
  const edges = [...stageEdges];
  const nodes: Omit<GraphNode, "rank">[] = pipeline.map((stage) => {
    const lane = laneOf(stage);
    const planned = !used.includes(stage);
    const found = planned ? [] : placed(report.assets, [stage], stageStep);
    const rented = lane ? lane.place === "rented" : found.some(({ step }) => step.placement === "rented");
    return {
      id: stage,
      label: stage,
      kind: rented ? "rented batch" : "stage",
      runs: rented ? "rental" : "local",
      lane: lane?.id ?? null,
      stage,
      planned,
      ...describe(found),
    };
  });
  for (const gate of spec.gates) {
    const mine = pipeline.filter((stage) => gate.stages.includes(stage));
    const finals = mine.filter((stage) => !stageEdges.some((edge) => edge.from === stage && mine.includes(edge.to)));
    if (!finals.length) continue;
    for (const edge of stageEdges.filter((candidate) => finals.includes(candidate.from))) {
      edges.splice(edges.indexOf(edge), 1, { from: gate.id, to: edge.to });
    }
    for (const stage of finals) edges.push({ from: stage, to: gate.id });
    nodes.push({
      id: gate.id,
      label: gate.label,
      kind: "user gate",
      runs: "local",
      lane: null,
      gate: gate.id,
      planned: !mine.some((stage) => used.includes(stage)),
      ...describe(
        placed(
          report.assets,
          finals.filter((stage) => used.includes(stage)),
          (run, stage) => gateSteps(run, stage).find((step) => step.gate === "owner"),
          (asset, stage) => keptRunThatWaits(asset, stage) ?? latestRun(asset, stage),
        ),
      ),
    });
  }
  for (const position of positionsOf(report, spec).filter((candidate) => candidate.status === "waits-on-rental")) {
    const first = stageAfterPreviews(spec);
    const node = nodes.find((candidate) => candidate.stage === first);
    if (!node || !first) continue;
    const reason = report.rentals.enabled ? position.detail : RENTALS_OFF;
    node.counts.blocked++;
    node.blocked = [...new Set([...node.blocked, reason])];
    node.assets = [
      ...node.assets,
      {
        asset: position.asset,
        kind: position.kind,
        batch: position.batch,
        round: position.round,
        stage: first,
        state: "blocked" as const,
        detail: reason,
        ready: false,
      },
    ].sort((a, b) => STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state) || a.asset.localeCompare(b.asset));
  }
  const rank = ranks(
    nodes.map((node) => node.id),
    edges,
  );
  return {
    nodes: nodes.map((node) => ({ ...node, rank: rank.get(node.id) ?? 0 })).sort((a, b) => a.rank - b.rank),
    edges: [...new Map(edges.map((edge) => [`${edge.from}>${edge.to}`, edge])).values()].sort(
      (a, b) => (rank.get(a.from) ?? 0) - (rank.get(b.from) ?? 0) || (rank.get(a.to) ?? 0) - (rank.get(b.to) ?? 0),
    ),
  };
}
