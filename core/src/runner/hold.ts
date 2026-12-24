import type { Stop } from "../documents.ts";
import { addToQueue, readQueue } from "./queue.ts";
import type { QueueEntry } from "./schema.ts";

export const HELD_FOR_RELEASE = "queued on hold: a person releases it";

export const heldForRelease = (): Stop => ({ reason: HELD_FOR_RELEASE, at: new Date().toISOString() });

export const queueOnHold = (store: string, document: unknown, file: string): QueueEntry =>
  addToQueue(store, document, file, heldForRelease());

export const batchesOnHold = (store: string): Set<string> =>
  new Set(
    readQueue(store)
      .filter(({ state, stop }) => state === "stopped" && stop?.reason === HELD_FOR_RELEASE)
      .map(({ batch }) => batch.name),
  );
