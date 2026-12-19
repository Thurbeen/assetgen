import { execFile, execFileSync } from "node:child_process";
import { envVar, legacyName } from "../compat.ts";

export const SECRET_TOOL_VARIABLE = "ASSETSMITH_SECRET_TOOL";

const secretTool = (env: NodeJS.ProcessEnv) => envVar(env, "SECRET_TOOL") || DEFAULT_SECRET_TOOL;

const DEFAULT_SECRET_TOOL = "secret-tool";
const attributes = (service: string) => ["service", service, "kind", "rental", "provider", "runpod"];
const ATTRIBUTES = attributes("assetsmith");
const LEGACY_ATTRIBUTES = attributes(legacyName("assetsmith"));
const LABEL = "assetsmith rental key";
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
  run(env, ["store", "--label", legacyName(LABEL), ...LEGACY_ATTRIBUTES], key);
}

export function clearRentalKey(env: NodeJS.ProcessEnv) {
  for (const attributes of [ATTRIBUTES, LEGACY_ATTRIBUTES]) run(env, ["clear", ...attributes]);
}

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
  await runAsync(env, ["store", "--label", legacyName(LABEL), ...LEGACY_ATTRIBUTES], key, TIMEOUT_MS);
}

export async function clearRentalKeyAsync(env: NodeJS.ProcessEnv) {
  for (const attributes of [ATTRIBUTES, LEGACY_ATTRIBUTES])
    await runAsync(env, ["clear", ...attributes], undefined, TIMEOUT_MS);
}
