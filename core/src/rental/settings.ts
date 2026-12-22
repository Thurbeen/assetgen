import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse } from "../contract.ts";
import { writeJsonAtomic } from "../runner/files.ts";
import { readJson } from "../store.ts";
import { accountKey, accountsOf, keyVariableOf, orderedAccounts } from "./accounts.ts";
import type { Provider } from "./provider.ts";
import { adapterOf } from "./registry.ts";
import { RUNPOD_API_KEY_VARIABLE, RUNPOD_BASE_URL } from "./runpod.ts";
import { type RentalAccount, type RentalSettings, Settings } from "./schema.ts";

export { RUNPOD_API_KEY_VARIABLE, RUNPOD_BASE_URL };

export const SETTINGS_FILE = "_pipeline/settings.json";

const DEFAULT_START_TIMEOUT_SECONDS = 600;
const DEFAULT_POLL_MS = 1000;

export class RentalRefusal extends Error {}

export function readSettings(store: string): Settings {
  const path = join(store, SETTINGS_FILE);
  return existsSync(path) ? parse(Settings, readJson(path), path) : { version: 2 };
}

const SETTINGS_LOCK_FILE = `${SETTINGS_FILE}.lock`;
const WAIT_FOR_LOCK_MS = 5;
const nap = new Int32Array(new SharedArrayBuffer(4));

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function holderOf(path: string): number | undefined {
  try {
    return Number.parseInt(readFileSync(path, "utf8"), 10) || undefined;
  } catch {
    return undefined;
  }
}

function underSettingsLock<Result>(store: string, write: () => Result): Result {
  const path = join(store, SETTINGS_LOCK_FILE);
  mkdirSync(dirname(path), { recursive: true });
  for (;;) {
    try {
      const fd = openSync(path, "wx");
      writeSync(fd, String(process.pid));
      closeSync(fd);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const holder = holderOf(path);
      if (holder !== undefined && !isAlive(holder)) unlinkSync(path);
      else Atomics.wait(nap, 0, 0, WAIT_FOR_LOCK_MS);
    }
  }
  try {
    return write();
  } finally {
    unlinkSync(path);
  }
}

export function changeRentals(store: string, change: (rentals: RentalSettings) => RentalSettings) {
  underSettingsLock(store, () => changeRentalsNow(store, change));
}

function changeRentalsNow(store: string, change: (rentals: RentalSettings) => RentalSettings) {
  const current = readSettings(store).rentals;
  const { baseUrl: _baseUrl, ...rest } = current ?? {};
  const path = join(store, SETTINGS_FILE);
  const rentals = change({
    ...rest,
    accounts: accountsOf(current),
    order: orderedAccounts(current).map((account) => account.id),
  });
  writeJsonAtomic(path, parse(Settings, { version: 3, rentals }, path));
}

export function setRentalsEnabled(store: string, enabled: boolean) {
  underSettingsLock(store, () => {
    const settings = readSettings(store);
    writeJsonAtomic(join(store, SETTINGS_FILE), { ...settings, rentals: { ...settings.rentals, enabled } });
  });
}

export function missingSetting(rentals: RentalSettings | undefined): string | undefined {
  if (rentals?.enabled !== true)
    return `rentals.enabled is not true in ${SETTINGS_FILE}: nothing is rented until the owner enables it`;
  if (rentals.ceiling === undefined)
    return `rentals.ceiling is not set in ${SETTINGS_FILE}: no instance is created without a spending ceiling in USD`;
  return undefined;
}

export const providerBaseUrl = (rentals: RentalSettings | undefined): string | undefined =>
  rentals?.enabled === true ? (rentals.baseUrl ?? RUNPOD_BASE_URL) : undefined;

export function connect(account: RentalAccount, rentals: RentalSettings | undefined, env: NodeJS.ProcessEnv): Provider {
  const adapter = adapterOf(account.provider);
  if (!adapter)
    throw new RentalRefusal(`account ${account.id} names the provider ${account.provider}, which is not registered`);
  const apiKey = accountKey(account, rentals, env);
  if (!apiKey) {
    const variable = keyVariableOf(account, rentals);
    throw new RentalRefusal(
      `${variable === undefined ? "" : `${variable} is not set in the environment and `}no key for account ${account.id} is in the keychain: the provider cannot be asked for anything`,
    );
  }
  return adapter.create({ baseUrl: account.baseUrl ?? adapter.baseUrl, apiKey });
}

export function providerOf(
  account: RentalAccount,
  rentals: RentalSettings | undefined,
  env: NodeJS.ProcessEnv,
): Provider {
  const missing = missingSetting(rentals);
  if (missing) throw new RentalRefusal(missing);
  if (!account.enabled) throw new RentalRefusal(`account ${account.id} is disabled`);
  return connect(account, rentals, env);
}

export function providerFor(rentals: RentalSettings | undefined, env: NodeJS.ProcessEnv): Provider {
  const [first] = orderedAccounts(rentals);
  if (!first) throw new RentalRefusal(`rentals.accounts in ${SETTINGS_FILE} lists no account`);
  return providerOf(first, rentals, env);
}

export const idleWindowMs = (rentals: RentalSettings) => (rentals.idleWindowSeconds ?? 0) * 1000;
export const startTimeoutMs = (rentals: RentalSettings) =>
  (rentals.startTimeoutSeconds ?? DEFAULT_START_TIMEOUT_SECONDS) * 1000;
export const pollMs = (rentals: RentalSettings) => rentals.pollMs ?? DEFAULT_POLL_MS;

export const agentCapOf = (store: string): number => readSettings(store).rentals?.agentCap ?? 0;
