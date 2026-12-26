import { existsSync } from "node:fs";
import { join } from "node:path";
import { isAnAgentsChoice } from "./decided-by.ts";
import { parseAdapterRegistry, parseBatch, type StageRecord } from "./documents.ts";
import { own, writeJsonAtomic } from "./runner/files.ts";
import { GATE_NEEDS, loadManifest, RANK, readReviews } from "./runner/plan.ts";
import { addToQueue, assertRunnerStore, batchProblems, PIPELINE, Refusal, readQueue } from "./runner/queue.ts";
import type { AdapterLoop, AdapterRegistry, Batch, QueueEntry } from "./runner/schema.ts";
import { readJson } from "./store.ts";

export type RoundTemplate = AdapterLoop["template"];
type AdapterRound = AdapterLoop["rounds"][number];

export const DEFAULT_ROUND_EVERY = 50;
const ADAPTER_FILE = ".safetensors";
const ADAPTER_KIND = "adapter";

export const adapterInputName = (loop: string) => `adapter/${loop}${ADAPTER_FILE}`;

const registryPath = (store: string) => join(store, PIPELINE, "adapters.json");

export function readRegistry(store: string): AdapterRegistry | undefined {
  const path = registryPath(store);
  return existsSync(path) ? parseAdapterRegistry(readJson(path), path) : undefined;
}

const writeRegistry = (store: string, registry: AdapterRegistry) =>
  writeJsonAtomic(registryPath(store), parseAdapterRegistry(registry, registryPath(store)));

export function approvalCount(store: string): number {
  const approved = readReviews(store).filter((entry) => entry.decision === "approved" && !isAnAgentsChoice(entry));
  return new Set(approved.map((entry) => `${entry.asset}\n${entry.stage}\n${entry.round}`)).size;
}

function roundBatch(name: string, loop: AdapterLoop, round: number): Batch {
  return parseBatch(
    {
      ...loop.template,
      name: `adapters-${name}-${round}`,
      round: "r1",
      assets: [{ id: `${name}-${round}`, kind: ADAPTER_KIND, params: {} }],
    },
    `round ${round} of the ${name} adapter`,
  );
}

export function initLoop(store: string, name: string, template: RoundTemplate, every: number): AdapterLoop {
  assertRunnerStore(store);
  const registry = readRegistry(store) ?? { version: 1, loops: {} };
  const earlier = own(registry.loops, name);
  const loop: AdapterLoop = {
    every,
    template,
    approvals_counted: earlier?.approvals_counted ?? approvalCount(store),
    rounds: earlier?.rounds ?? [],
  };
  const problems = batchProblems(roundBatch(name, loop, loop.rounds.length + 1));
  if (problems.length)
    throw new Refusal(`the round template of the ${name} adapter is refused: ${problems.join("; ")}`);
  writeRegistry(store, { ...registry, loops: { ...registry.loops, [name]: loop } });
  return loop;
}

export function queueDueRounds(store: string, at = new Date()): QueueEntry[] {
  const registry = readRegistry(store);
  if (!registry) return [];
  const approvals = approvalCount(store);
  const inQueue = new Set(readQueue(store).map((entry) => entry.batch.name));
  const queued: QueueEntry[] = [];
  let due = false;
  for (const [name, loop] of Object.entries(registry.loops)) {
    if (approvals - loop.approvals_counted < loop.every) continue;
    due = true;
    const round = loop.rounds.length + 1;
    const batch = roundBatch(name, loop, round);
    if (!inQueue.has(batch.name)) queued.push(addToQueue(store, batch, batch.name));
    loop.approvals_counted = approvals;
    loop.rounds.push({ round, batch: batch.name, asset: `${name}-${round}`, queued_at: at.toISOString(), approvals });
  }
  if (due) writeRegistry(store, registry);
  return queued;
}

export function settleRounds(store: string): void {
  const registry = readRegistry(store);
  if (!registry) return;
  let changed = false;
  for (const loop of Object.values(registry.loops))
    loop.rounds = loop.rounds.map((round) => {
      if (round.state) return round;
      const { state, sha256, verdict } = roundReport(store, round, loop.template);
      if (state === "training" || !sha256 || !verdict) return round;
      changed = true;
      return { ...round, state, sha256, verdict };
    });
  if (changed) writeRegistry(store, registry);
}

export type RoundState = "training" | "keep" | "drop";

export type AdapterRoundReport = Omit<AdapterRound, "state"> & {
  state: RoundState;
  sha256?: string;
  verdict?: string;
  seed?: number;
  held_out?: string[];
};

export type KeptAdapter = { loop: string; round: number; file: string; sha256: string };

export type AdapterLoopReport = {
  loop: string;
  every: number;
  new_approvals: number;
  stages: string[];
  rounds: AdapterRoundReport[];
  kept: KeptAdapter | null;
};

type Trained = { record: StageRecord; path: string; sha256: string };

function passedItsGate(template: RoundTemplate, stage: string, record: StageRecord): boolean {
  const gate = template.stages.find((candidate) => candidate.stage === stage)?.gate ?? "checks";
  return RANK[record.state] >= RANK[GATE_NEEDS[gate]];
}

function trainedOf(store: string, round: AdapterRound, template: RoundTemplate): Trained | undefined {
  let found: Trained | undefined;
  for (const { stages } of Object.values(loadManifest(store, round.asset)?.rounds ?? {}))
    for (const [stage, record] of Object.entries(stages)) {
      const adapter = Object.entries(record.outputs).find(([path]) => path.endsWith(ADAPTER_FILE));
      if (!adapter || !passedItsGate(template, stage, record)) continue;
      if (round.sha256 && adapter[1] !== round.sha256) continue;
      found = { record, path: adapter[0], sha256: adapter[1] };
    }
  return found;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const comparesWithBaseline = (evaluation: unknown) =>
  isObject(evaluation) &&
  Object.keys(evaluation).length > 0 &&
  Object.values(evaluation).every((arms) => isObject(arms) && "baseline" in arms && "candidate" in arms);

function heldOutOf(metrics: Record<string, unknown>): string[] {
  const files = isObject(metrics.dataset) && Array.isArray(metrics.dataset.files) ? metrics.dataset.files : [];
  return files.flatMap((file) => (isObject(file) && file.held_out === true ? [String(file.path)] : []));
}

function roundReport(store: string, round: AdapterRound, template: RoundTemplate): AdapterRoundReport {
  const trained = trainedOf(store, round, template);
  if (!trained) return { state: "training", ...round };
  const metrics = trained.record.metrics;
  const verdict = typeof metrics.verdict === "string" ? metrics.verdict : "no verdict";
  const won = verdict.startsWith("keep") && comparesWithBaseline(metrics.evaluation);
  const seed =
    isObject(metrics.settings) && typeof metrics.settings.seed === "number" ? metrics.settings.seed : undefined;
  return {
    state: won ? "keep" : "drop",
    sha256: trained.sha256,
    verdict,
    ...round,
    ...(seed === undefined ? {} : { seed }),
    held_out: heldOutOf(metrics),
  };
}

function pathOf(store: string, asset: string, sha256: string): string | undefined {
  for (const { stages } of Object.values(loadManifest(store, asset)?.rounds ?? {}))
    for (const record of Object.values(stages))
      for (const [path, written] of Object.entries(record.outputs)) if (written === sha256) return path;
  return undefined;
}

function keptOf(store: string, loop: string, rounds: AdapterRoundReport[]): KeptAdapter | null {
  const won = rounds.findLast((round) => round.state === "keep");
  const path = won?.sha256 && pathOf(store, won.asset, won.sha256);
  if (!won?.sha256 || !path) return null;
  return { loop, round: won.round, file: `../${won.asset}/${path}`, sha256: won.sha256 };
}

export function adapterReport(store: string): AdapterLoopReport[] {
  const registry = readRegistry(store);
  if (!registry) return [];
  const approvals = approvalCount(store);
  return Object.entries(registry.loops).map(([loop, spec]) => {
    const rounds = spec.rounds.map((round) => roundReport(store, round, spec.template));
    return {
      loop,
      every: spec.every,
      new_approvals: approvals - spec.approvals_counted,
      stages: spec.template.stages.map((stage) => stage.stage),
      rounds,
      kept: keptOf(store, loop, rounds),
    };
  });
}

export function keptAdapter(store: string, loop: string): KeptAdapter | null {
  const spec = own(readRegistry(store)?.loops ?? {}, loop);
  return spec
    ? keptOf(
        store,
        loop,
        spec.rounds.map((round) => roundReport(store, round, spec.template)),
      )
    : null;
}
