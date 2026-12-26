import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parse } from "../contract.ts";
import { writeJsonAtomic } from "../runner/files.ts";
import { isHeld, runnerLockName } from "../runner/lock.ts";
import { readJson } from "../store.ts";
import { rentalsDir } from "./ledger.ts";
import { RentalWait } from "./schema.ts";

const waitsDir = (store: string) => join(rentalsDir(store), "waits");
const NOT_A_FILE_CHARACTER = /[^A-Za-z0-9._+-]/g;
const waitPath = (store: string, { batch, worker }: Pick<RentalWait, "batch" | "worker">) =>
  join(waitsDir(store), `${batch}--${worker.replace(NOT_A_FILE_CHARACTER, "-")}.json`);
const stopFile = (store: string) => join(rentalsDir(store), "stop-waiting");

export function writeWait(store: string, wait: RentalWait) {
  const path = waitPath(store, wait);
  writeJsonAtomic(path, parse(RentalWait, wait, path));
}

export const clearWait = (store: string, of: Pick<RentalWait, "batch" | "worker">) =>
  rmSync(waitPath(store, of), { force: true });

export function clearWaits(store: string) {
  rmSync(waitsDir(store), { recursive: true, force: true });
  rmSync(stopFile(store), { force: true });
}

function readWait(path: string): RentalWait[] {
  try {
    return [parse(RentalWait, readJson(path), path)];
  } catch {
    return [];
  }
}

function waitFiles(store: string): string[] {
  try {
    return readdirSync(waitsDir(store)).filter((file) => file.endsWith(".json"));
  } catch {
    return [];
  }
}

export function readWaits(store: string): RentalWait[] {
  const waits = waitFiles(store).flatMap((file) => readWait(join(waitsDir(store), file)));
  if (waits.every((wait) => wait.ended !== undefined) || isHeld(runnerLockName(store))) return waits;
  return waits.map((wait) => ({ ended: "the runner ended while it waited: start the run again", ...wait }));
}

export function stopWaiting(store: string): string[] {
  const waiting = readWaits(store).filter((wait) => wait.ended === undefined);
  if (waiting.length === 0) return [];
  writeJsonAtomic(stopFile(store), waiting);
  return waiting.map((wait) => wait.batch);
}

export function isAskedToStop(store: string, { batch, worker, since }: RentalWait): boolean {
  try {
    const toStop = readJson(stopFile(store)) as RentalWait[];
    return toStop.some((wait) => wait.batch === batch && wait.worker === worker && wait.since === since);
  } catch {
    return false;
  }
}

export const stopIsHonoured = (store: string) => rmSync(stopFile(store), { force: true });
