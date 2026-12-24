import { runnerLockName, tryLock } from "./runner/lock.ts";
import { assertRunnerStore, readQueue } from "./runner/queue.ts";
import { openRentals } from "./rental/provisioner.ts";

export type Watched = { ok: boolean; deleted: { name: string; id: string; reason: string }[] };

export async function watchdog(
  store: string,
  env: NodeJS.ProcessEnv,
  warn: (message: string) => void,
): Promise<Watched> {
  assertRunnerStore(store);
  const rentals = openRentals({ store, env, warn });
  const alone = await tryLock(runnerLockName(store), `watchdog pid ${process.pid}`);
  try {
    const deleted = await rentals.sweep(
      "release" in alone,
      { mustAsk: true },
      () => new Map(readQueue(store).map((entry) => [entry.batch.name, entry.state])),
    );
    return { ok: !rentals.troubled, deleted };
  } finally {
    if ("release" in alone) await alone.release();
  }
}

export const watchdogLines = ({ deleted }: Watched): string[] => [
  ...deleted.map((instance) => `deleted ${instance.name} (${instance.id}): ${instance.reason}`),
  `${deleted.length} instances deleted`,
];
