import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { legacyAccountId, orderedAccounts } from "./rental/accounts.ts";
import type { Starter } from "./rental/allowance.ts";
import { billedSeconds, costOfSeconds } from "./rental/ledger.ts";
import { readSettings as readRentalSettings } from "./rental/settings.ts";
import { computeShare, splitOfInstance } from "./rental/utilisation.ts";
import { isHeld, runnerLockName } from "./runner/lock.ts";
import { PIPELINE, readQueue } from "./runner/queue.ts";
import { readJson } from "./store.ts";

export type RentalState = "starting" | "running" | "deleted";

export type PaidTime = {
  startup: number;
  model_load: number;
  compute: number;
  waiting: number;
  sending: number;
  compute_share: number;
};

export type RentalInstance = {
  name: string;
  provider: string;
  account: string | null;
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
  paid_time: PaidTime | null;
  started_by?: Starter;
};

export type AccountSpend = {
  id: string;
  provider: string;
  label: string;
  enabled: boolean;
  ceiling: number | null;
  spent: number;
};

export type RentalsReport = {
  enabled: boolean;
  ceiling: number | null;
  spent: number;
  remaining: number | null;
  instances: RentalInstance[];
  unreadable: string[];
  accounts: AccountSpend[];
};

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

type Lifetime = Omit<Parameters<typeof splitOfInstance>[0], "sampled">;

function paidTimeOf(raw: Raw, lifetime: Lifetime, seconds: number, now: number): PaidTime | null {
  if (!isRecord(raw.sampled)) return null;
  const [model_load, compute, waiting] = [raw.sampled.model_load, raw.sampled.compute, raw.sampled.waiting].map(number);
  if (!model_load && !compute && !waiting) return null;
  const sampled = { model_load: model_load ?? 0, compute: compute ?? 0, waiting: waiting ?? 0 };
  const { idle, ...split } = splitOfInstance({ ...lifetime, sampled }, now);
  return {
    ...split,
    waiting: split.waiting + idle,
    sending: (isRecord(raw.transfers) ? number(raw.transfers.seconds) : undefined) ?? 0,
    compute_share: computeShare({ ...split, idle }, seconds) ?? 0,
  };
}

function starterOf(raw: unknown): Starter | undefined {
  if (!isRecord(raw)) return undefined;
  const [who, name] = [text(raw.who), text(raw.name)];
  if (raw.kind === "person" && who) return { kind: "person", who };
  return raw.kind === "agent" && name ? { kind: "agent", name } : undefined;
}

function readInstance(raw: unknown, runningBatches: Set<string>, now: number): RentalInstance | undefined {
  if (!isRecord(raw)) return undefined;
  const name = text(raw.name);
  const batch = text(raw.batch);
  const createdAt = text(raw.created_at);
  const price = number(raw.price_per_hour);
  const runningAt = textOrNull(raw.running_at);
  const deletedAt = textOrNull(raw.deleted_at);
  const stopAt = text(raw.stop_at);
  if (!name || !batch || !createdAt || price === undefined || runningAt === undefined || deletedAt === undefined)
    return undefined;
  if ([createdAt, runningAt, deletedAt, stopAt ?? null].some((at) => at !== null && Number.isNaN(Date.parse(at))))
    return undefined;
  const billedTime = { created_at: createdAt, deleted_at: deletedAt, stop_at: stopAt };
  const seconds = billedSeconds(billedTime, now);
  const startedBy = starterOf(raw.started_by);
  const state: RentalState = deletedAt !== null ? "deleted" : runningAt === null ? "starting" : "running";
  return {
    name,
    provider: text(raw.provider) ?? "",
    account: text(raw.account) ?? null,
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
    cost: costOfSeconds(price, seconds),
    jobs: number(raw.jobs) ?? 0,
    forgotten: state !== "deleted" && !runningBatches.has(batch),
    transfers: transfersOf(raw.transfers),
    paid_time: paidTimeOf(raw, { ...billedTime, running_at: runningAt }, seconds, now),
    ...(startedBy ? { started_by: startedBy } : {}),
  };
}

function spendPerAccount(store: string, instances: RentalInstance[]): AccountSpend[] {
  let rentals: ReturnType<typeof readRentalSettings>["rentals"];
  try {
    rentals = readRentalSettings(store).rentals;
  } catch {
    return [];
  }
  const legacy = legacyAccountId(rentals);
  return orderedAccounts(rentals).map((account) => ({
    id: account.id,
    provider: account.provider,
    label: account.label,
    enabled: account.enabled,
    ceiling: account.ceiling ?? null,
    spent: instances
      .filter((instance) => (instance.account ?? legacy) === account.id)
      .reduce((sum, instance) => sum + instance.cost, 0),
  }));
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
    accounts: spendPerAccount(store, instances),
  };
}
