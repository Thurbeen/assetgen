import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

export function justBeforeLock<T>(nth: number, change: () => void, work: () => T): T {
  const { exec } = DatabaseSync.prototype;
  let locks = 0;
  DatabaseSync.prototype.exec = function (sql) {
    if (sql === "BEGIN EXCLUSIVE" && ++locks === nth) change();
    return exec.call(this, sql);
  };
  try {
    const result = work();
    assert.ok(locks >= nth, `the lock was taken ${locks} times, so the change was not made`);
    return result;
  } finally {
    DatabaseSync.prototype.exec = exec;
  }
}
