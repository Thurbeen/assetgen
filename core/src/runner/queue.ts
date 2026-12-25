import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseBatch, parseQueueEntry, parseStoreMarker, type Stop } from "../documents.ts";
import { readJson } from "../store.ts";
import { IN_PROCESS_STAGES } from "../stages/index.ts";
import { carryOver, isCarriedOver, waitsForCarryOver } from "./carry-over.ts";
import { own, writeJsonAtomic } from "./files.ts";
import { isHeld, runnerLockName } from "./lock.ts";
import type { Batch, QueueEntry } from "./schema.ts";

export class Refusal extends Error {
  readonly details: Record<string, unknown>;
  constructor(message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.details = details;
  }
}

export const PIPELINE = "_pipeline";
export const MARKER = `${PIPELINE}/store.json`;
const MANIFEST = "manifest.json";

const queueDir = (store: string) => join(store, PIPELINE, "queue");

const entryPath = (store: string, name: string) => join(queueDir(store), `${name}.json`);

export function assertRunnerStore(store: string) {
  const marker = join(store, MARKER);
  if (!existsSync(marker))
    throw new Refusal(
      `${store} is not a runner store: it holds no ${MARKER}, so the runner does not write to it. Make a store in an empty folder with: node core/src/cli.ts init --store PATH`,
    );
  parseStoreMarker(readJson(marker), marker);
}

export function initStore(store: string): "created" | "already there" {
  if (existsSync(join(store, MARKER))) {
    assertRunnerStore(store);
    return "already there";
  }
  if (readdirSync(store).length > 0)
    throw new Refusal(
      `${store} is not empty: the runner does not take over a store another program writes. Give it an empty folder.`,
    );
  writeJsonAtomic(join(store, MARKER), { version: 2, id: newStoreId() });
  return "created";
}

const STORE_ID_BYTES = 6;

const newStoreId = () => randomBytes(STORE_ID_BYTES).toString("hex");

export const storeIdOf = (store: string): string | undefined =>
  parseStoreMarker(readJson(join(store, MARKER)), join(store, MARKER)).id;

export function ensureStoreId(store: string): string {
  const path = join(store, MARKER);
  const marker = parseStoreMarker(readJson(path), path);
  if (marker.id !== undefined) return marker.id;
  const id = newStoreId();
  writeJsonAtomic(path, parseStoreMarker({ ...marker, id }, path));
  return id;
}

export function batchProblems(batch: Batch): string[] {
  const problems: string[] = [];
  const earlier = new Set<string>();
  for (const { stage, worker, needs, takes, placement } of batch.stages) {
    if (stage === MANIFEST)
      problems.push(`${MANIFEST} is not a stage name: the asset folder holds a file of that name`);
    if (earlier.has(stage)) problems.push(`stage ${stage} is listed twice`);
    const transport = own(batch.workers, worker)?.transport;
    if (!transport) problems.push(`stage ${stage} names the worker ${worker}, which the batch does not define`);
    else if (transport.kind === "in-process" && !own(IN_PROCESS_STAGES, transport.stage))
      problems.push(
        `stage ${stage} runs the in-process stage ${transport.stage}, which the core does not have; it has ${Object.keys(IN_PROCESS_STAGES).join(", ")}`,
      );
    for (const need of needs)
      if (!earlier.has(need)) problems.push(`stage ${stage} needs ${need}, which is not a stage before it`);
    for (const from of Object.keys(takes ?? {}))
      if (!needs.includes(from)) problems.push(`stage ${stage} takes outputs of ${from}, which it does not need`);
    if (placement === "rented" && transport && !own(batch.workers, worker)?.rental)
      problems.push(
        `stage ${stage} is placed rented and its worker ${worker} has no rental block (image, gpu_type, port, startup_seconds, seconds_per_job)`,
      );
    earlier.add(stage);
  }
  if (batch.stop_after !== undefined && !earlier.has(batch.stop_after))
    problems.push(`stop_after names ${batch.stop_after}, which is not a stage of the batch`);
  const ids = batch.assets.map((asset) => asset.id);
  for (const id of new Set(ids.filter((id, index) => ids.indexOf(id) !== index)))
    problems.push(`asset ${id} is listed twice`);
  return problems;
}

export const stoppedAfter = (batch: Batch) => `stopped after ${batch.stop_after}`;

export function stagesHeldAfter(batch: Batch): Set<string> {
  const at = batch.stages.findIndex((definition) => definition.stage === batch.stop_after);
  return new Set(at < 0 ? [] : batch.stages.slice(at + 1).map((definition) => definition.stage));
}

export function writeEntry(store: string, entry: QueueEntry) {
  writeJsonAtomic(entryPath(store, entry.batch.name), parseQueueEntry(entry, entryPath(store, entry.batch.name)));
}

export function queueableBatch(store: string, document: unknown, source = "the batch"): Batch {
  assertRunnerStore(store);
  const batch = parseBatch(document, source);
  const problems = batchProblems(batch);
  if (problems.length) throw new Refusal(`batch ${batch.name} is refused: ${problems.join("; ")}`);
  if (existsSync(entryPath(store, batch.name)))
    throw new Refusal(`batch ${batch.name} is already in the queue; give the new one another name`);
  return batch;
}

export function addToQueue(store: string, document: unknown, source?: string, stop?: Stop): QueueEntry {
  const batch = queueableBatch(store, document, source);
  carryOverUnlessARunnerWorks(store);
  mkdirSync(queueDir(store), { recursive: true });
  const entry: QueueEntry = {
    version: 2,
    added_at: new Date().toISOString(),
    batch,
    ...(stop ? { state: "stopped", stop } : { state: "queued" }),
  };
  writeEntry(store, entry);
  return entry;
}

export function carryOverSavedPipeline(store: string): void {
  if (existsSync(join(store, MARKER)) && !isCarriedOver(store))
    carryOver(store, entriesInFiles(store), (entry) => writeEntry(store, entry));
}

function carryOverUnlessARunnerWorks(store: string): void {
  if (waitsForCarryOver(store) && !isHeld(runnerLockName(store))) carryOverSavedPipeline(store);
}

export function readQueue(store: string): QueueEntry[] {
  carryOverUnlessARunnerWorks(store);
  return entriesInFiles(store);
}

function entriesInFiles(store: string): QueueEntry[] {
  if (!existsSync(queueDir(store))) return [];
  return readdirSync(queueDir(store))
    .filter((file) => file.endsWith(".json"))
    .map((file) => parseQueueEntry(readJson(join(queueDir(store), file)), join(queueDir(store), file)))
    .sort((a, b) => a.added_at.localeCompare(b.added_at) || a.batch.name.localeCompare(b.batch.name));
}

export function nextBatchName(store: string, prefix: string): string {
  const taken = new Set(readQueue(store).map((entry) => entry.batch.name));
  for (let n = 1; ; n += 1) if (!taken.has(`${prefix}-${n}`)) return `${prefix}-${n}`;
}
