import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "../contract.ts";
import { writeJsonAtomic } from "../runner/files.ts";
import { isHeld, runnerLockName } from "../runner/lock.ts";
import { readJson } from "../store.ts";
import { rentalsDir } from "./ledger.ts";
import { RentalWait } from "./schema.ts";

const waitsDir = (store: string) => join(rentalsDir(store), "waits");
const waitPath = (store: string, batch: string) => join(waitsDir(store), `${batch}.json`);
const stopFile = (store: string) => join(rentalsDir(store), "stop-waiting");

export function writeWait(store: string, wait: RentalWait) {
  const path = waitPath(store, wait.batch);
  writeJsonAtomic(path, parse(RentalWait, wait, path));
}

export const clearWait = (store: string, batch: string) => rmSync(waitPath(store, batch), { force: true });

export function clearWaits(store: string) {
  rmSync(waitsDir(store), { recursive: true, force: true });
  rmSync(stopFile(store), { force: true });
}

function readWait(path: string): RentalWait[] {
  try {
    return [parse(RentalWait, readJson(path), path)];
  } catch (error) {
    if (!existsSync(path)) return [];
    throw error;
  }
}

export function readWaits(store: string): RentalWait[] {
  if (!existsSync(waitsDir(store))) return [];
  const waits = readdirSync(waitsDir(store))
    .filter((file) => file.endsWith(".json"))
    .flatMap((file) => readWait(join(waitsDir(store), file)));
  if (waits.every((wait) => wait.ended !== undefined) || isHeld(runnerLockName(store))) return waits;
  return waits.map((wait) => ({ ended: "the runner ended while it waited: start the run again", ...wait }));
}

export function stopWaiting(store: string): string[] {
  const waiting = readWaits(store).filter((wait) => wait.ended === undefined);
  if (waiting.length === 0) return [];
  mkdirSync(rentalsDir(store), { recursive: true });
  writeFileSync(stopFile(store), "");
  return waiting.map((wait) => wait.batch);
}

export const isAskedToStopWaiting = (store: string) => existsSync(stopFile(store));
