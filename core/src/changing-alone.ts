import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { NAME } from "./compat.ts";
import { lock } from "./runner/lock.ts";
import { assertRunnerStore } from "./runner/queue.ts";

const lockNameOf = (store: string, document: string) =>
  `${NAME}-${document}-${createHash("sha256").update(realpathSync(store)).digest("hex")}`;

export async function changingAlone<Result>(
  store: string,
  document: "current" | "attached",
  change: () => Result,
): Promise<Result> {
  assertRunnerStore(store);
  const held = await lock(lockNameOf(store, document), `process ${process.pid}`);
  try {
    return change();
  } finally {
    await held.release();
  }
}
