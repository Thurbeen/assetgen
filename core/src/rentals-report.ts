import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isHeld, runnerLockName } from "./runner/lock.ts";
import { PIPELINE, readQueue } from "./runner/queue.ts";
import { readJson } from "./store.ts";

export type RentalState = "starting" | "running" | "deleted";

export type RentalInstance = {
  name: string;
  provider: string;
  id: string | null;
  batch: string;
  worker: string;
  stages: string[];
  gpu_type: string;
  gpu_count: number;
  price_per_hour: number;
  created_at: string;
  running_at: string | null;
  deleted_at: string | null;
  state: RentalState;
  seconds: number;
  cost: number;
  jobs: number;
  forgotten: boolean;
  transfers: { files: number; bytes: number; retries: number };
};

export type RentalsReport = {
  enabled: boolean;
  ceiling: number | null;
  spent: number;
  remaining: number | null;
  instances: RentalInstance[];
  unreadable: string[];
};

const SECONDS_PER_HOUR = 3600;

type Raw = Record<string, unknown>;

const isRecord = (value: unknown): value is Raw => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown) => (typeof value === "string" ? value : undefined);
const textOrNull = (value: unknown) => (value === null ? null : text(value));
const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

function readSettings(store: string): { enabled: boolean; ceiling: number | null } {
  const path = join(store, PIPELINE, "settings.json");
  const settings = existsSync(path) ? readJson(path) : undefined;
  const rentals = isRecord(settings) && isRecord(settings.rentals) ? settings.rentals : {};
  return { enabled: rentals.enabled === true, ceiling: number(rentals.ceiling) ?? null };
}

function transfersOf(raw: unknown): RentalInstance["transfers"] {
  const counted = isRecord(raw) ? raw : {};
  return {
    files: number(counted.files) ?? 0,
    bytes: number(counted.bytes) ?? 0,
    retries: number(counted.retries) ?? 0,
  };
}

function readInstance(raw: unknown, runningBatches: Set<string>, now: number): RentalInstance | undefined {
  if (!isRecord(raw)) return undefined;
  const name = text(raw.name);
  const batch = text(raw.batch);
  const createdAt = text(raw.created_at);
  const price = number(raw.price_per_hour);
  const runningAt = textOrNull(raw.running_at);
  const deletedAt = textOrNull(raw.deleted_at);
  if (!name || !batch || !createdAt || price === undefined || runningAt === undefined || deletedAt === undefined)
    return undefined;
  if ([createdAt, runningAt, deletedAt].some((at) => at !== null && Number.isNaN(Date.parse(at)))) return undefined;
  const seconds = Math.max(0, ((deletedAt === null ? now : Date.parse(deletedAt)) - Date.parse(createdAt)) / 1000);
  const state: RentalState = deletedAt !== null ? "deleted" : runningAt === null ? "starting" : "running";
  return {
    name,
    provider: text(raw.provider) ?? "",
    id: textOrNull(raw.id) ?? null,
    batch,
    worker: text(raw.worker) ?? "",
    stages: Array.isArray(raw.stages) ? raw.stages.filter((stage): stage is string => typeof stage === "string") : [],
    gpu_type: text(raw.gpu_type) ?? "",
    gpu_count: number(raw.gpu_count) ?? 1,
    price_per_hour: price,
    created_at: createdAt,
    running_at: runningAt,
    deleted_at: deletedAt,
    state,
    seconds,
    cost: (price * seconds) / SECONDS_PER_HOUR,
    jobs: number(raw.jobs) ?? 0,
    forgotten: state !== "deleted" && !runningBatches.has(batch),
    transfers: transfersOf(raw.transfers),
  };
}

export function rentalsReport(store: string, now = Date.now()): RentalsReport {
  const settings = readSettings(store);
  const dir = join(store, PIPELINE, "rentals", "instances");
  const files = existsSync(dir) ? readdirSync(dir).filter((file) => file.endsWith(".json")) : [];
  const runnerAlive = existsSync(store) && isHeld(runnerLockName(store));
  const runningBatches = new Set(
    runnerAlive
      ? readQueue(store)
          .filter((entry) => entry.state === "running")
          .map((entry) => entry.batch.name)
      : [],
  );
  const instances: RentalInstance[] = [];
  const unreadable: string[] = [];
  for (const file of files) {
    let raw: unknown;
    try {
      raw = readJson(join(dir, file));
    } catch {
      raw = undefined;
    }
    const instance = readInstance(raw, runningBatches, now);
    if (instance) instances.push(instance);
    else unreadable.push(file);
  }
  instances.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.name.localeCompare(b.name));
  const spent = instances.reduce((sum, instance) => sum + instance.cost, 0);
  return {
    ...settings,
    spent,
    remaining: settings.ceiling === null ? null : settings.ceiling - spent,
    instances,
    unreadable,
  };
}
