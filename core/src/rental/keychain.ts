import { execFile, execFileSync } from "node:child_process";
import { envVar, FORMER_NAME, NAME } from "../compat.ts";

export const SECRET_TOOL_VARIABLE = "THURCAST_SECRET_TOOL";

const secretTool = (env: NodeJS.ProcessEnv) => envVar(env, "SECRET_TOOL") || DEFAULT_SECRET_TOOL;

const DEFAULT_SECRET_TOOL = "secret-tool";
const attributes = (service: string) => ["service", service, "kind", "rental", "provider", "runpod"];
const ATTRIBUTES = attributes(NAME);
const LEGACY_ATTRIBUTES = attributes(FORMER_NAME);
const LABEL = `${NAME} rental key`;
const TIMEOUT_MS = 10_000;

const run = (env: NodeJS.ProcessEnv, args: string[], input?: string) =>
  execFileSync(secretTool(env), args, {
    input,
    timeout: TIMEOUT_MS,
    stdio: ["pipe", "pipe", "ignore"],
    encoding: "utf8",
  });

const lookupIn = (env: NodeJS.ProcessEnv, attributes: string[]): string | undefined => {
  try {
    return run(env, ["lookup", ...attributes]).trim() || undefined;
  } catch {
    return undefined;
  }
};

export const lookupRentalKey = (env: NodeJS.ProcessEnv): string | undefined =>
  lookupIn(env, ATTRIBUTES) ?? lookupIn(env, LEGACY_ATTRIBUTES);

export function storeRentalKey(key: string, env: NodeJS.ProcessEnv) {
  run(env, ["store", "--label", LABEL, ...ATTRIBUTES], key);
}

export function clearRentalKey(env: NodeJS.ProcessEnv) {
  for (const attributes of [ATTRIBUTES, LEGACY_ATTRIBUTES]) run(env, ["clear", ...attributes]);
}

export type AccountRef = { provider: string; id: string };

const accountAttributes = (env: NodeJS.ProcessEnv, account: AccountRef) => [
  "service",
  envVar(env, "KEYCHAIN_SERVICE") || NAME,
  "kind",
  "rental-account",
  "provider",
  account.provider,
  "account",
  account.id,
];

const accountLabel = (account: AccountRef) => `${NAME} ${account.provider} key for ${account.id}`;

export const lookupAccountKey = (env: NodeJS.ProcessEnv, account: AccountRef): string | undefined =>
  lookupIn(env, accountAttributes(env, account));

export type KeychainLookup = { status: "found"; key: string } | { status: "absent" | "unavailable" | "unknown" };

const NOT_FOUND_EXIT = 1;

function runAsync(env: NodeJS.ProcessEnv, args: string[], input: string | undefined, timeoutMs: number) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile(secretTool(env), args, { timeout: timeoutMs, encoding: "utf8" }, (error, stdout) =>
      error ? reject(error) : resolve(stdout),
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(input ?? "");
  });
}

async function lookupAsyncIn(env: NodeJS.ProcessEnv, attributes: string[], timeoutMs: number): Promise<KeychainLookup> {
  try {
    const key = (await runAsync(env, ["lookup", ...attributes], undefined, timeoutMs)).trim();
    return key ? { status: "found", key } : { status: "absent" };
  } catch (error) {
    const { code } = error as { code?: unknown };
    if (code === "ENOENT") return { status: "unavailable" };
    return { status: code === NOT_FOUND_EXIT ? "absent" : "unknown" };
  }
}

export async function lookupRentalKeyAsync(env: NodeJS.ProcessEnv, timeoutMs = TIMEOUT_MS): Promise<KeychainLookup> {
  const current = await lookupAsyncIn(env, ATTRIBUTES, timeoutMs);
  return current.status === "absent" ? lookupAsyncIn(env, LEGACY_ATTRIBUTES, timeoutMs) : current;
}

export async function storeRentalKeyAsync(key: string, env: NodeJS.ProcessEnv) {
  await runAsync(env, ["store", "--label", LABEL, ...ATTRIBUTES], key, TIMEOUT_MS);
}

export async function clearRentalKeyAsync(env: NodeJS.ProcessEnv) {
  for (const attributes of [ATTRIBUTES, LEGACY_ATTRIBUTES])
    await runAsync(env, ["clear", ...attributes], undefined, TIMEOUT_MS);
}

export async function lookupAccountKeyAsync(
  env: NodeJS.ProcessEnv,
  account: AccountRef,
  timeoutMs = TIMEOUT_MS,
): Promise<KeychainLookup> {
  return lookupAsyncIn(env, accountAttributes(env, account), timeoutMs);
}

export async function storeAccountKeyAsync(key: string, env: NodeJS.ProcessEnv, account: AccountRef) {
  await runAsync(env, ["store", "--label", accountLabel(account), ...accountAttributes(env, account)], key, TIMEOUT_MS);
}

export async function clearAccountKeyAsync(env: NodeJS.ProcessEnv, account: AccountRef) {
  await runAsync(env, ["clear", ...accountAttributes(env, account)], undefined, TIMEOUT_MS);
}

const secretAttributes = (env: NodeJS.ProcessEnv, name: string) => [
  "service",
  envVar(env, "KEYCHAIN_SERVICE") || NAME,
  "kind",
  "secret",
  "name",
  name,
];

export const lookupSecret = (env: NodeJS.ProcessEnv, name: string): string | undefined =>
  lookupIn(env, secretAttributes(env, name));

export function storeSecret(env: NodeJS.ProcessEnv, name: string, label: string, value: string) {
  run(env, ["store", "--label", `${NAME} ${label}`, ...secretAttributes(env, name)], value);
}

export function clearSecret(env: NodeJS.ProcessEnv, name: string) {
  run(env, ["clear", ...secretAttributes(env, name)]);
}
