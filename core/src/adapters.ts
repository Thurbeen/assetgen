import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseAdapterRegistry, parseBatch, type StageRecord } from "./documents.ts";
import { own, writeJsonAtomic } from "./runner/files.ts";
import { isProduced, loadManifest, readReviews } from "./runner/plan.ts";
import { addToQueue, assertRunnerStore, batchProblems, PIPELINE, Refusal } from "./runner/queue.ts";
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
  const approved = readReviews(store).filter((entry) => entry.decision === "approved");
  return new Set(approved.map((entry) => `${entry.asset}\n${entry.stage}\n${entry.round}`)).size;
}

function roundBatch(name: string, loop: AdapterLoop, round: number): Batch {
  return parseBatch(
    {
      ...loop.template,
      name: `${loop.template.name}-${round}`,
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
  const queued: QueueEntry[] = [];
  for (const [name, loop] of Object.entries(registry.loops)) {
    if (approvals - loop.approvals_counted < loop.every) continue;
    const round = loop.rounds.length + 1;
    const batch = roundBatch(name, loop, round);
    queued.push(addToQueue(store, batch, batch.name));
    loop.approvals_counted = approvals;
    loop.rounds.push({ round, batch: batch.name, asset: `${name}-${round}`, queued_at: at.toISOString(), approvals });
  }
  if (queued.length) writeRegistry(store, registry);
  return queued;
}

export type RoundState = "training" | "keep" | "drop";

export type AdapterRoundReport = AdapterRound & {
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

function trainedOf(store: string, asset: string): Trained | undefined {
  let found: Trained | undefined;
  for (const { stages } of Object.values(loadManifest(store, asset)?.rounds ?? {}))
    for (const record of Object.values(stages)) {
      const adapter = Object.entries(record.outputs).find(([path]) => path.endsWith(ADAPTER_FILE));
      if (adapter && isProduced(record)) found = { record, path: adapter[0], sha256: adapter[1] };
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

function roundReport(store: string, round: AdapterRound): AdapterRoundReport {
  const trained = trainedOf(store, round.asset);
  if (!trained) return { ...round, state: "training" };
  const metrics = trained.record.metrics;
  const verdict = typeof metrics.verdict === "string" ? metrics.verdict : "no verdict";
  const won = verdict.startsWith("keep") && comparesWithBaseline(metrics.evaluation);
  const seed =
    isObject(metrics.settings) && typeof metrics.settings.seed === "number" ? metrics.settings.seed : undefined;
  return {
    ...round,
    state: won ? "keep" : "drop",
    sha256: trained.sha256,
    verdict,
    ...(seed === undefined ? {} : { seed }),
    held_out: heldOutOf(metrics),
  };
}

function keptOf(store: string, loop: string, rounds: AdapterRoundReport[]): KeptAdapter | null {
  const won = rounds.findLast((round) => round.state === "keep");
  const trained = won && trainedOf(store, won.asset);
  if (!won || !trained) return null;
  return { loop, round: won.round, file: `../${won.asset}/${trained.path}`, sha256: trained.sha256 };
}

export function adapterReport(store: string): AdapterLoopReport[] {
  const registry = readRegistry(store);
  if (!registry) return [];
  const approvals = approvalCount(store);
  return Object.entries(registry.loops).map(([loop, spec]) => {
    const rounds = spec.rounds.map((round) => roundReport(store, round));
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
        spec.rounds.map((round) => roundReport(store, round)),
      )
    : null;
}
