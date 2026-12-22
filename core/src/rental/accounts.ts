import {
  type KeychainLookup,
  lookupAccountKey,
  lookupAccountKeyAsync,
  lookupRentalKey,
  lookupRentalKeyAsync,
} from "./keychain.ts";
import { adapterOf } from "./registry.ts";
import { RUNPOD_ADAPTER } from "./runpod.ts";
import type { RentalAccount, RentalInstance, RentalSettings } from "./schema.ts";

export const DEFAULT_ACCOUNT_ID = RUNPOD_ADAPTER.id;

export function accountsOf(rentals: RentalSettings | undefined): RentalAccount[] {
  if (rentals?.accounts) return rentals.accounts;
  return [
    {
      id: DEFAULT_ACCOUNT_ID,
      provider: RUNPOD_ADAPTER.id,
      label: RUNPOD_ADAPTER.label,
      ...(rentals?.baseUrl === undefined ? {} : { baseUrl: rentals.baseUrl }),
      enabled: true,
    },
  ];
}

export function orderedAccounts(rentals: RentalSettings | undefined): RentalAccount[] {
  const all = accountsOf(rentals);
  const order = rentals?.order ?? [];
  return [
    ...order.flatMap((id) => all.filter((account) => account.id === id)),
    ...all.filter((account) => !order.includes(account.id)),
  ];
}

const isFirstOfItsProvider = (account: RentalAccount, rentals: RentalSettings | undefined) =>
  accountsOf(rentals).find((other) => other.provider === account.provider)?.id === account.id;

export const legacyAccountId = (rentals: RentalSettings | undefined): string =>
  accountsOf(rentals).find((account) => account.provider === RUNPOD_ADAPTER.id)?.id ?? DEFAULT_ACCOUNT_ID;

export const accountOfRecord = (record: RentalInstance, rentals: RentalSettings | undefined): string =>
  record.account ?? legacyAccountId(rentals);

export const keyVariableOf = (account: RentalAccount, rentals: RentalSettings | undefined): string | undefined =>
  isFirstOfItsProvider(account, rentals) ? adapterOf(account.provider)?.keyVariable : undefined;

const readsTheFirstKey = (account: RentalAccount, rentals: RentalSettings | undefined) =>
  isFirstOfItsProvider(account, rentals) && account.provider === RUNPOD_ADAPTER.id;

export async function accountKeyAsync(
  account: RentalAccount,
  rentals: RentalSettings | undefined,
  env: NodeJS.ProcessEnv,
  timeoutMs?: number,
): Promise<KeychainLookup> {
  const variable = keyVariableOf(account, rentals);
  const fromEnv = variable === undefined ? undefined : env[variable];
  if (fromEnv) return { status: "found", key: fromEnv };
  const own = await lookupAccountKeyAsync(env, account, timeoutMs);
  if (own.status !== "absent" || !readsTheFirstKey(account, rentals)) return own;
  return lookupRentalKeyAsync(env, timeoutMs);
}

export function accountKey(
  account: RentalAccount,
  rentals: RentalSettings | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const variable = keyVariableOf(account, rentals);
  const fromEnv = variable === undefined ? undefined : env[variable];
  return (
    fromEnv || lookupAccountKey(env, account) || (readsTheFirstKey(account, rentals) ? lookupRentalKey(env) : undefined)
  );
}
