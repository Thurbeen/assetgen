import { execFile, execFileSync } from "node:child_process";

export const SECRET_TOOL_VARIABLE = "ASSETGEN_SECRET_TOOL";

const DEFAULT_SECRET_TOOL = "secret-tool";
const ATTRIBUTES = ["service", "assetgen", "kind", "rental", "provider", "runpod"];
const LABEL = "assetgen rental key";
const TIMEOUT_MS = 10_000;

const run = (env: NodeJS.ProcessEnv, args: string[], input?: string) =>
  execFileSync(env[SECRET_TOOL_VARIABLE] || DEFAULT_SECRET_TOOL, args, {
    input,
    timeout: TIMEOUT_MS,
    stdio: ["pipe", "pipe", "ignore"],
    encoding: "utf8",
  });

export function lookupRentalKey(env: NodeJS.ProcessEnv): string | undefined {
  try {
    return run(env, ["lookup", ...ATTRIBUTES]).trim() || undefined;
  } catch {
    return undefined;
  }
}

export const storeRentalKey = (key: string, env: NodeJS.ProcessEnv) =>
  void run(env, ["store", "--label", LABEL, ...ATTRIBUTES], key);

export const clearRentalKey = (env: NodeJS.ProcessEnv) => void run(env, ["clear", ...ATTRIBUTES]);

export type KeychainLookup = { status: "found"; key: string } | { status: "absent" | "unavailable" | "unknown" };

const NOT_FOUND_EXIT = 1;

function runAsync(env: NodeJS.ProcessEnv, args: string[], input: string | undefined, timeoutMs: number) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile(
      env[SECRET_TOOL_VARIABLE] || DEFAULT_SECRET_TOOL,
      args,
      { timeout: timeoutMs, encoding: "utf8" },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(input ?? "");
  });
}

export async function lookupRentalKeyAsync(env: NodeJS.ProcessEnv, timeoutMs = TIMEOUT_MS): Promise<KeychainLookup> {
  try {
    const key = (await runAsync(env, ["lookup", ...ATTRIBUTES], undefined, timeoutMs)).trim();
    return key ? { status: "found", key } : { status: "absent" };
  } catch (error) {
    const { code } = error as { code?: unknown };
    if (code === "ENOENT") return { status: "unavailable" };
    return { status: code === NOT_FOUND_EXIT ? "absent" : "unknown" };
  }
}

export const storeRentalKeyAsync = async (key: string, env: NodeJS.ProcessEnv) =>
  void (await runAsync(env, ["store", "--label", LABEL, ...ATTRIBUTES], key, TIMEOUT_MS));

export const clearRentalKeyAsync = async (env: NodeJS.ProcessEnv) =>
  void (await runAsync(env, ["clear", ...ATTRIBUTES], undefined, TIMEOUT_MS));
