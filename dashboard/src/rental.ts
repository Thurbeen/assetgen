import { existsSync } from "node:fs";
import { join } from "node:path";
import { envVar, NAME } from "../../core/src/compat.ts";
import { accountKeyAsync, accountOfRecord, keyVariableOf, orderedAccounts } from "../../core/src/rental/accounts.ts";
import { clearAccountKeyAsync, lookupRentalKeyAsync, storeAccountKeyAsync } from "../../core/src/rental/keychain.ts";
import { readInstances } from "../../core/src/rental/ledger.ts";
import { ProviderError } from "../../core/src/rental/provider.ts";
import { rentalStatus } from "../../core/src/rental/provisioner.ts";
import { adapterOf, adapters } from "../../core/src/rental/registry.ts";
import { RUNPOD_ADAPTER, RUNPOD_API_KEY_VARIABLE } from "../../core/src/rental/runpod.ts";
import type { RentalAccount, RentalSettings } from "../../core/src/rental/schema.ts";
import { changeRentals, readSettings, SETTINGS_FILE } from "../../core/src/rental/settings.ts";
import { NAME_PATTERN } from "../../core/src/schema/common.ts";
import type { Config } from "./config.ts";
import { Refused } from "./review.ts";

const MAX_KEY_LENGTH = 512;
const STATUS_TIMEOUT_MS = 2000;
const ACCOUNT_ID = new RegExp(NAME_PATTERN);

export type KeyState = "stored" | "absent" | "unavailable" | "unknown";

function storeOf(config: Config): string {
  if (!existsSync(config.store)) throw new Refused(409, `the store ${config.store} does not exist`);
  return config.store;
}

const rentalsOf = (config: Config): RentalSettings | undefined =>
  existsSync(config.store) ? readSettings(config.store).rentals : undefined;

export async function rentalState(config: Config, env: NodeJS.ProcessEnv) {
  const rentals = rentalsOf(config);
  const status = existsSync(config.store) ? rentalStatus(config.store) : undefined;
  const spentBy = new Map(status?.accounts.map((account) => [account.id, account.spent]));
  const accounts = await Promise.all(
    orderedAccounts(rentals).map(async (account) => {
      const { status: key } = await accountKeyAsync(account, rentals, env, STATUS_TIMEOUT_MS);
      return {
        ...account,
        baseUrl: account.baseUrl ?? adapterOf(account.provider)?.baseUrl ?? null,
        ceiling: account.ceiling ?? null,
        key: (key === "found" ? "stored" : key) as KeyState,
        spent: spentBy.get(account.id) ?? 0,
      };
    }),
  );
  return {
    cli: NAME,
    keychainService: envVar(env, "KEYCHAIN_SERVICE") || NAME,
    file: join(config.store, SETTINGS_FILE),
    enabled: rentals?.enabled === true,
    ceiling: rentals?.ceiling ?? null,
    agentCap: rentals?.agentCap ?? 0,
    spent: status?.spent ?? 0,
    providers: adapters().map(({ id, label, baseUrl }) => ({ id, label, baseUrl })),
    order: accounts.map((account) => account.id),
    accounts,
  };
}

const fieldOf = (body: unknown, field: string): unknown => (body as Record<string, unknown> | null)?.[field];

function textField(body: unknown, field: string, required: boolean): string | undefined {
  const value = fieldOf(body, field);
  if (value === undefined && !required) return undefined;
  if (typeof value !== "string" || !value.trim()) throw new Refused(400, `${field} must be text`);
  return value.trim();
}

function ceilingField(body: unknown): number | undefined {
  const value = fieldOf(body, "ceiling");
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
    throw new Refused(400, "ceiling must be a number of USD above 0, or null");
  return value;
}

export function setStoreCeiling(config: Config, body: unknown) {
  const ceiling = ceilingField(body);
  changeRentals(storeOf(config), ({ ceiling: _, ...rest }) => (ceiling === undefined ? rest : { ...rest, ceiling }));
  return { ok: true, ceiling: ceiling ?? null };
}

const THIS_MACHINE = new Set(["127.0.0.1", "localhost", "[::1]"]);

function checkBaseUrl(baseUrl: string) {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Refused(400, "baseUrl must be a URL");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && THIS_MACHINE.has(url.hostname)))
    throw new Refused(400, "baseUrl must be https, or http on this machine: the account's key is sent there");
}

function newKey(body: unknown): string {
  const key = fieldOf(body, "key");
  if (typeof key !== "string" || !key.trim() || key.length > MAX_KEY_LENGTH || /[\0\r\n]/.test(key))
    throw new Refused(400, `key must be one line of text up to ${MAX_KEY_LENGTH} characters`);
  return key.trim();
}

function accountIn(config: Config, id: string): RentalAccount {
  const account = orderedAccounts(rentalsOf(config)).find((each) => each.id === id);
  if (!account) throw new Refused(404, `no account ${id} is in rentals.accounts`);
  return account;
}

const replaced = (rentals: RentalSettings, id: string, change: (account: RentalAccount) => RentalAccount) => ({
  ...rentals,
  accounts: (rentals.accounts ?? []).map((account) => (account.id === id ? change(account) : account)),
});

function addAccount(config: Config, body: unknown) {
  const store = storeOf(config);
  const id = textField(body, "id", true) as string;
  if (!ACCOUNT_ID.test(id))
    throw new Refused(400, "id must start with a letter or digit and hold only letters, digits, . _ + -");
  const provider = textField(body, "provider", true) as string;
  if (!adapterOf(provider)) throw new Refused(400, `no provider ${provider} is registered`);
  if (orderedAccounts(rentalsOf(config)).some((account) => account.id === id))
    throw new Refused(409, `an account ${id} exists already`);
  const baseUrl = textField(body, "baseUrl", false);
  if (baseUrl !== undefined) checkBaseUrl(baseUrl);
  const ceiling = ceilingField(body);
  const account: RentalAccount = {
    id,
    provider,
    label: textField(body, "label", false) ?? id,
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(ceiling === undefined ? {} : { ceiling }),
    enabled: false,
  };
  changeRentals(store, (rentals) => ({
    ...rentals,
    accounts: [...(rentals.accounts ?? []), account],
    order: [...(rentals.order ?? []), id],
  }));
  return { ok: true, account: id };
}

async function keyOf(config: Config, account: RentalAccount, env: NodeJS.ProcessEnv): Promise<string> {
  const found = await accountKeyAsync(account, rentalsOf(config), env);
  if (found.status !== "found") throw new Refused(409, `no key is stored for account ${account.id}: save one first`);
  return found.key;
}

async function testAccount(config: Config, account: RentalAccount, env: NodeJS.ProcessEnv) {
  const adapter = adapterOf(account.provider);
  if (!adapter) throw new Refused(409, `the provider ${account.provider} is not registered`);
  const apiKey = await keyOf(config, account, env);
  try {
    const message = await adapter.create({ baseUrl: account.baseUrl ?? adapter.baseUrl, apiKey }).verify();
    return { ok: true, message };
  } catch (error) {
    if (!(error instanceof ProviderError)) throw error;
    throw new Refused(502, `${adapter.label} refused the test: ${error.message}`);
  }
}

async function saveKey(account: RentalAccount, body: unknown, env: NodeJS.ProcessEnv) {
  const key = newKey(body);
  try {
    await storeAccountKeyAsync(key, env, account);
  } catch {
    throw new Refused(502, "secret-tool could not store the key");
  }
  return { ok: true };
}

async function servesTheKeyFromBefore(
  account: RentalAccount,
  rentals: RentalSettings | undefined,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const variable = keyVariableOf(account, rentals);
  if (variable === undefined) return false;
  if (env[variable]) return true;
  return account.provider === RUNPOD_ADAPTER.id && (await lookupRentalKeyAsync(env)).status !== "absent";
}

async function removeAccount(config: Config, account: RentalAccount, env: NodeJS.ProcessEnv) {
  const store = storeOf(config);
  const rentals = rentalsOf(config);
  if (await servesTheKeyFromBefore(account, rentals, env))
    throw new Refused(
      409,
      `account ${account.id} serves ${RUNPOD_API_KEY_VARIABLE} or the key saved before accounts, or the keychain cannot say whether it holds that key; the next account of its provider would inherit it: switch the account off instead`,
    );
  const open = readInstances(store).filter(
    (record) => record.deleted_at === null && accountOfRecord(record, rentals) === account.id,
  );
  if (open.length > 0)
    throw new Refused(
      409,
      `account ${account.id} has ${open.length} instances not deleted on record: run the watchdog first`,
    );
  changeRentals(store, (current) => ({
    ...current,
    accounts: (current.accounts ?? []).filter((each) => each.id !== account.id),
    order: (current.order ?? []).filter((id) => id !== account.id),
  }));
  try {
    await clearAccountKeyAsync(env, account);
  } catch {
    throw new Refused(502, `account ${account.id} is removed, but secret-tool could not clear its key`);
  }
  return { ok: true };
}

function setOrder(config: Config, body: unknown) {
  const store = storeOf(config);
  const order = fieldOf(body, "order");
  const known = orderedAccounts(rentalsOf(config)).map((account) => account.id);
  if (!Array.isArray(order) || order.some((id) => typeof id !== "string" || !known.includes(id)))
    throw new Refused(400, `order must list account ids out of ${known.join(", ")}`);
  if (new Set(order).size !== order.length) throw new Refused(400, "order names an account twice");
  changeRentals(store, (rentals) => ({ ...rentals, order: order as string[] }));
  return { ok: true, order };
}

function decodedId(id: string): string {
  try {
    return decodeURIComponent(id);
  } catch {
    throw new Refused(404, "no such account");
  }
}

const ACCOUNT_VERBS = ["key", "test", "enable", "disable", "remove", "ceiling"] as const;
const ACCOUNT_ACTION = new RegExp(`^accounts/([^/]+)/(${ACCOUNT_VERBS.join("|")})$`);

export const RENTAL_ROUTES = [
  "POST /api/settings/rental/accounts",
  "POST /api/settings/rental/order",
  ...ACCOUNT_VERBS.map((verb) => `POST /api/settings/rental/accounts/ID/${verb}`),
];

export async function rentalAction(config: Config, action: string, body: unknown, env: NodeJS.ProcessEnv) {
  if (action === "accounts") return addAccount(config, body);
  if (action === "order") return setOrder(config, body);
  const matched = ACCOUNT_ACTION.exec(action);
  if (!matched) throw new Refused(404, "no such action");
  const [, id = "", verb] = matched;
  const account = accountIn(config, decodedId(id));
  if (verb === "key") return saveKey(account, body, env);
  if (verb === "test") return testAccount(config, account, env);
  if (verb === "remove") return removeAccount(config, account, env);
  const store = storeOf(config);
  if (verb === "enable") await keyOf(config, account, env);
  if (verb === "ceiling") {
    const ceiling = ceilingField(body);
    changeRentals(store, (rentals) =>
      replaced(rentals, account.id, ({ ceiling: _, ...rest }) => (ceiling === undefined ? rest : { ...rest, ceiling })),
    );
    return { ok: true, ceiling: ceiling ?? null };
  }
  changeRentals(store, (rentals) => replaced(rentals, account.id, (each) => ({ ...each, enabled: verb === "enable" })));
  return { ok: true, enabled: verb === "enable" };
}
