import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parse } from "../contract.ts";
import { writeJsonAtomic } from "../runner/files.ts";
import { PIPELINE } from "../runner/queue.ts";
import { readJson } from "../store.ts";
import { RentalInstance } from "./schema.ts";

const SECONDS_PER_HOUR = 3600;

export const rentalsDir = (store: string) => join(store, PIPELINE, "rentals");

const instancesDir = (store: string) => join(rentalsDir(store), "instances");

const instancePath = (store: string, name: string) => join(instancesDir(store), `${name}.json`);

export function readInstance(store: string, name: string): RentalInstance | undefined {
  const path = instancePath(store, name);
  return existsSync(path) ? parse(RentalInstance, readJson(path), path) : undefined;
}

export function readInstances(store: string): RentalInstance[] {
  if (!existsSync(instancesDir(store))) return [];
  return readdirSync(instancesDir(store))
    .filter((file) => file.endsWith(".json"))
    .map((file) => parse(RentalInstance, readJson(join(instancesDir(store), file)), join(instancesDir(store), file)))
    .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.name.localeCompare(b.name));
}

export function writeInstance(store: string, record: RentalInstance) {
  const path = instancePath(store, record.name);
  writeJsonAtomic(path, parse(RentalInstance, record, path));
}

export const billedSeconds = (record: RentalInstance, now: number): number =>
  Math.max(
    0,
    ((record.deleted_at === null ? now : Date.parse(record.deleted_at)) - Date.parse(record.created_at)) / 1000,
  );

export const costOfSeconds = (pricePerHour: number, seconds: number): number =>
  (pricePerHour * seconds) / SECONDS_PER_HOUR;

export const costOf = (record: RentalInstance, now: number): number =>
  costOfSeconds(record.price_per_hour, billedSeconds(record, now));

export const spent = (store: string, now: number): number =>
  readInstances(store).reduce((sum, record) => sum + costOf(record, now), 0);

export const spentIn = (
  records: RentalInstance[],
  accountOf: (record: RentalInstance) => string,
  account: string,
  now: number,
) => records.filter((record) => accountOf(record) === account).reduce((sum, record) => sum + costOf(record, now), 0);
