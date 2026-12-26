import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PIPELINE } from "./pipeline-folder.ts";
import { assertRunnerStore, Refusal } from "./queue.ts";

const WAIT_MS = 15_000;
const held = new Set<string>();

function lockOf(store: string): DatabaseSync {
  const path = join(store, PIPELINE, ".reviews.lock");
  let lock: DatabaseSync | undefined;
  try {
    lock = new DatabaseSync(path, { timeout: WAIT_MS });
    lock.exec("BEGIN EXCLUSIVE");
    return lock;
  } catch (error) {
    lock?.close();
    throw new Refusal(
      `the reviews of this store cannot be locked: ${path}: ${(error as Error).message}. Another thurcast may be writing them, or the folder cannot be written; nothing changed`,
    );
  }
}

export function withReviewsLocked<Result>(store: string, work: () => Result): Result {
  const key = resolve(store);
  if (held.has(key)) return work();
  assertRunnerStore(store);
  const lock = lockOf(store);
  held.add(key);
  try {
    return work();
  } finally {
    held.delete(key);
    lock.close();
  }
}
