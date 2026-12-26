import { statSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PIPELINE } from "./pipeline-folder.ts";
import { assertRunnerStore, queueFiles, Refusal } from "./queue.ts";

const SQLITE_BUSY = 5;
const MOST_READS = 5;
const held = new Set<string>();
let waitMs = 15_000;

export const neverWaitForTheReviewsLock = () => {
  waitMs = 0;
};

export class AnotherIsRecorded extends Refusal {
  constructor(what = "another decision is being recorded") {
    super(`${what}: try again in a moment; nothing changed`);
  }
}

function lockOf(store: string): DatabaseSync {
  const path = join(store, PIPELINE, ".reviews.lock");
  let lock: DatabaseSync | undefined;
  try {
    lock = new DatabaseSync(path, { timeout: waitMs });
    lock.exec("BEGIN EXCLUSIVE");
    return lock;
  } catch (error) {
    lock?.close();
    if ((error as { errcode?: number }).errcode === SQLITE_BUSY) throw new AnotherIsRecorded();
    throw new Refusal(
      `the reviews of this store cannot be locked: ${path}: ${(error as Error).message}. The folder may not be writable; nothing changed`,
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

const stateOf = (store: string, assets: string[]) =>
  [
    ...["reviews.json", "review-notes.json", "adapters.json", "current.json"].map((name) =>
      join(store, PIPELINE, name),
    ),
    ...queueFiles(store),
    ...assets.map((asset) => join(store, asset, "manifest.json")),
  ]
    .map((path) => statSync(path, { bigint: true, throwIfNoEntry: false }))
    .map((file) => (file ? [file.ino, file.size, file.mtimeNs].join("/") : "none"))
    .join(" ");

export function recordUnlessMoved<Read, Result>(
  store: string,
  read: () => Read,
  record: (found: Read) => Result,
  assets: string[] = [],
): Result {
  for (let reads = 0; reads < MOST_READS; reads++) {
    const before = stateOf(store, assets);
    const found = read();
    const done = withReviewsLocked(store, () =>
      stateOf(store, assets) === before ? { result: record(found) } : undefined,
    );
    if (done) return done.result;
  }
  throw new AnotherIsRecorded("the store kept changing while it was read");
}
