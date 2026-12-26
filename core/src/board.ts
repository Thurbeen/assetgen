import type { AssetSteps, StepsReport } from "./steps.ts";
import {
  flow,
  type GraphEdge,
  keptRunThatWaits,
  latestRun,
  needsOf,
  type NodeState,
  noStates,
  STATE_ORDER,
  stepChip,
  stepReason,
} from "./workflow-graph.ts";
import { type AssetPosition, positionsOf } from "./workflow.ts";

export type StripStep = { step: string; state: NodeState; reason?: string; round?: string };

export type BoardRow = {
  asset: string;
  kind: string;
  batch: string;
  round: string;
  stage: string | null;
  state: NodeState;
  detail: string;
  strip: StripStep[];
  next?: string;
};

export type Board = { assets: BoardRow[]; counts: Record<NodeState, number> };

const STATE_OF: Record<AssetPosition["status"], NodeState> = {
  "waits-on-user": "waiting-for-you",
  "waits-on-rental": "blocked",
  failed: "failed",
  stopped: "blocked",
  running: "running",
  queued: "queued",
  done: "done",
};

function stepNamesInNeedsOrder({ runs }: AssetSteps): string[] {
  const needs = new Map<string, Set<string>>();
  for (const run of runs)
    for (const step of run.steps.filter(({ kind }) => kind === "stage"))
      needs.set(step.stage, new Set([...(needs.get(step.stage) ?? []), ...needsOf(run, step)]));
  const seen = new Set<string>();
  const ordered: string[] = [];
  const place = (name: string) => {
    const mine = needs.get(name);
    if (!mine || seen.has(name)) return;
    seen.add(name);
    mine.forEach(place);
    ordered.push(name);
  };
  [...needs.keys()].forEach(place);
  return ordered;
}

const SHOWN_BEFORE_A_WAIT = new Set<NodeState>(["failed", "running"]);
const NEEDS_A_REASON = new Set<NodeState>(["blocked", "failed"]);

function stripStep(asset: AssetSteps, name: string): StripStep[] {
  const run = latestRun(asset, name);
  if (!run) return [];
  const steps = run.steps
    .filter(({ stage }) => stage === name)
    .map((step) => ({ state: stepChip(run, step), reason: step.error ?? stepReason(run, step) }));
  const first = STATE_ORDER.flatMap((state) => steps.find((step) => step.state === state) ?? [])[0];
  if (!first) return [];
  const kept = keptRunThatWaits(asset, name);
  if (kept && !SHOWN_BEFORE_A_WAIT.has(first.state)) {
    const round = kept.steps.find(({ stage }) => stage === name)?.round ?? kept.round;
    return [{ step: name, state: "waiting-for-you", round }];
  }
  return [{ step: name, state: first.state, ...(NEEDS_A_REASON.has(first.state) ? { reason: first.reason } : {}) }];
}

function nextOnOtherAssets(names: string[], edges: GraphEdge[]): string | undefined {
  const last = names.at(-1);
  return edges.find(({ from, to }) => from === last && !names.includes(to))?.to;
}

const NO_FIXED_STAGES = { lanes: [], gates: [] };

export function boardOf(report: StepsReport): Board {
  const counts = noStates();
  const edges = flow(report);
  const stepsOf = new Map(report.assets.map((asset) => [asset.id, asset]));
  const assets = positionsOf(report, NO_FIXED_STAGES).map((position): BoardRow => {
    const { asset, kind, batch, round, stage, detail } = position;
    const state = STATE_OF[position.status];
    counts[state] += 1;
    const own = stepsOf.get(asset);
    const names = own ? stepNamesInNeedsOrder(own) : [];
    const next = nextOnOtherAssets(names, edges);
    return {
      asset,
      kind,
      batch,
      round,
      stage,
      state,
      detail,
      strip: own ? names.flatMap((name) => stripStep(own, name)) : [],
      ...(next ? { next } : {}),
    };
  });
  return { assets, counts };
}
