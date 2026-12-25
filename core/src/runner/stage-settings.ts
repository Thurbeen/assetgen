import { bulkRootOf } from "../bulk.ts";
import { readQueue } from "./queue.ts";
import type { Batch, Placement, QueueEntry, StorageRoot } from "./schema.ts";

type BatchStage = Batch["stages"][number];

export type Executor = { place: Placement; gpu?: string };

export const batchAsRun = (batch: Batch): Batch => ({
  ...batch,
  stages: batch.stages.map((definition) => ({ ...definition, placement: definition.placement ?? "local" })),
});

export const queueAsRun = (store: string, notQueuedYet: QueueEntry[] = []): QueueEntry[] =>
  [...readQueue(store), ...notQueuedYet].map((entry) => ({ ...entry, batch: batchAsRun(entry.batch) }));

export const executorOf = (definition: BatchStage): Executor => ({
  place: definition.placement ?? "local",
  ...(definition.placement === "local" && definition.gpu ? { gpu: definition.gpu } : {}),
});

export function writesTo(store: string, storage: StorageRoot | undefined): string {
  if (storage === "store") return store;
  return bulkRootOf(store) ?? store;
}

export const storageProblems = (store: string, batch: Batch): string[] =>
  bulkRootOf(store) !== undefined
    ? []
    : batch.stages
        .filter((definition) => definition.storage === "bulk")
        .map(
          (definition) =>
            `stage ${definition.stage} writes to the bulk folder, and no bulk folder is set for this store`,
        );
