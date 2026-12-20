import { existsSync } from "node:fs";
import { join } from "node:path";
import { parse } from "../contract.ts";
import { writeJsonAtomic } from "../runner/files.ts";
import { readJson } from "../store.ts";
import { lookupRentalKey } from "./keychain.ts";
import type { Provider } from "./provider.ts";
import { runpod } from "./runpod.ts";
import { type RentalSettings, Settings } from "./schema.ts";

export const SETTINGS_FILE = "_pipeline/settings.json";
export const RUNPOD_BASE_URL = "https://api.runpod.io/v2";
export const RUNPOD_API_KEY_VARIABLE = "RUNPOD_API_KEY";

const DEFAULT_START_TIMEOUT_SECONDS = 600;
const DEFAULT_POLL_MS = 1000;

export class RentalRefusal extends Error {}

export function readSettings(store: string): Settings {
  const path = join(store, SETTINGS_FILE);
  return existsSync(path) ? parse(Settings, readJson(path), path) : { version: 2 };
}

export function setRentalsEnabled(store: string, enabled: boolean) {
  const settings = readSettings(store);
  writeJsonAtomic(join(store, SETTINGS_FILE), { ...settings, rentals: { ...settings.rentals, enabled } });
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

export const rentalApiKey = (env: NodeJS.ProcessEnv): string | undefined =>
  env[RUNPOD_API_KEY_VARIABLE] || lookupRentalKey(env);

export function providerFor(rentals: RentalSettings | undefined, env: NodeJS.ProcessEnv): Provider {
  const missing = missingSetting(rentals);
  const baseUrl = providerBaseUrl(rentals);
  if (missing || baseUrl === undefined) throw new RentalRefusal(missing ?? "");
  const apiKey = rentalApiKey(env);
  if (!apiKey)
    throw new RentalRefusal(
      `${RUNPOD_API_KEY_VARIABLE} is not set in the environment and no key is in the keychain: the provider cannot be asked for anything`,
    );
  return runpod({ baseUrl, apiKey });
}

export const idleWindowMs = (rentals: RentalSettings) => (rentals.idleWindowSeconds ?? 0) * 1000;
export const startTimeoutMs = (rentals: RentalSettings) =>
  (rentals.startTimeoutSeconds ?? DEFAULT_START_TIMEOUT_SECONDS) * 1000;
export const pollMs = (rentals: RentalSettings) => rentals.pollMs ?? DEFAULT_POLL_MS;

export const agentCapOf = (store: string): number => readSettings(store).rentals?.agentCap ?? 0;
