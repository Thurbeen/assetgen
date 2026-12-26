import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse } from "./contract.ts";
import type { StageRecord } from "./documents.ts";
import { writeJsonAtomic } from "./runner/files.ts";
import { lock } from "./runner/lock.ts";
import { PIPELINE } from "./runner/pipeline-folder.ts";
import { assertRunnerStore } from "./runner/queue.ts";
import { type GoOn, GoOns } from "./schema/go-on.ts";
import { readJson } from "./store.ts";

export const GO_ON_FILE = `${PIPELINE}/go-on.json`;

export type Picture = Pick<GoOn, "asset" | "round" | "stage">;

export function readGoOns(store: string): GoOn[] {
  const path = join(store, GO_ON_FILE);
  return existsSync(path) ? parse(GoOns, readJson(path), path).entries : [];
}

export const goesOnWith = (store: string, { asset, round, stage }: Picture, { outputs }: StageRecord): boolean =>
  readGoOns(store).some(
    (entry) =>
      entry.asset === asset &&
      entry.round === round &&
      entry.stage === stage &&
      isDeepStrictEqual(entry.outputs, outputs),
  );

const lockNameOf = (store: string) =>
  `thurcast-go-on-${createHash("sha256").update(realpathSync(store)).digest("hex")}`;

export type RecordedGoOns = { entries: GoOn[]; lost: GoOn[] };

export async function recordGoOns(store: string, find: () => Omit<GoOn, "at">[]): Promise<RecordedGoOns> {
  assertRunnerStore(store);
  const held = await lock(lockNameOf(store), `process ${process.pid}`);
  try {
    const at = new Date().toISOString();
    const added = find().map((entry) => ({ ...entry, at }));
    const document = { version: 1, entries: [...readGoOns(store), ...added] } satisfies GoOns;
    writeJsonAtomic(join(store, GO_ON_FILE), parse(GoOns, document, GO_ON_FILE));
    const recorded = readGoOns(store);
    const isKept = (entry: GoOn) => recorded.some((each) => isDeepStrictEqual(each, entry));
    return { entries: added.filter(isKept), lost: added.filter((entry) => !isKept(entry)) };
  } finally {
    await held.release();
  }
}
