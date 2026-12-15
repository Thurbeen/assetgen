import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseBatch, parseQueueEntry } from "../documents.ts";
import { writeJsonAtomic } from "./files.ts";
import type { Batch, QueueEntry } from "./schema.ts";

export class Refusal extends Error {}

export const PIPELINE = "_pipeline";

const queueDir = (store: string) => join(store, PIPELINE, "queue");

const entryPath = (store: string, name: string) => join(queueDir(store), `${name}.json`);

export function assertRunnerStore(store: string) {
  if (existsSync(join(store, PIPELINE, "approvals.json")))
    throw new Refusal(`${store} holds ${PIPELINE}/approvals.json, so the Python pipeline and its dashboard write this store: the runner does not write to it. Run on a store of its own.`);
}

export const RENTALS_DISABLED = "rentals are disabled until the owner enables them (docs/decisions.md)";

export function batchProblems(batch: Batch): string[] {
  const problems: string[] = [];
  const earlier = new Set<string>();
  for (const { stage, worker, needs, placement } of batch.stages) {
    if (earlier.has(stage)) problems.push(`stage ${stage} is listed twice`);
    if (!(worker in batch.workers)) problems.push(`stage ${stage} names the worker ${worker}, which the batch does not define`);
    for (const need of needs) if (!earlier.has(need)) problems.push(`stage ${stage} needs ${need}, which is not a stage before it`);
    if (placement === "rented") problems.push(`stage ${stage} asks for a rented placement: ${RENTALS_DISABLED}. Use local.`);
    earlier.add(stage);
  }
  const ids = batch.assets.map((asset) => asset.id);
  for (const id of new Set(ids.filter((id, index) => ids.indexOf(id) !== index))) problems.push(`asset ${id} is listed twice`);
  return problems;
}

export function writeEntry(store: string, entry: QueueEntry) {
  writeJsonAtomic(entryPath(store, entry.batch.name), parseQueueEntry(entry, entryPath(store, entry.batch.name)));
}

export function addToQueue(store: string, document: unknown, source = "the batch"): QueueEntry {
  assertRunnerStore(store);
  const batch = parseBatch(document, source);
  const problems = batchProblems(batch);
  if (problems.length) throw new Refusal(`batch ${batch.name} is refused: ${problems.join("; ")}`);
  if (existsSync(entryPath(store, batch.name))) throw new Refusal(`batch ${batch.name} is already in the queue; give the new one another name`);
  mkdirSync(queueDir(store), { recursive: true });
  const entry: QueueEntry = { version: 2, state: "queued", added_at: new Date().toISOString(), batch };
  writeEntry(store, entry);
  return entry;
}

export function readQueue(store: string): QueueEntry[] {
  if (!existsSync(queueDir(store))) return [];
  return readdirSync(queueDir(store))
    .filter((file) => file.endsWith(".json"))
    .map((file) => parseQueueEntry(JSON.parse(readFileSync(join(queueDir(store), file), "utf8")), join(queueDir(store), file)))
    .sort((a, b) => a.added_at.localeCompare(b.added_at) || a.batch.name.localeCompare(b.batch.name));
}
