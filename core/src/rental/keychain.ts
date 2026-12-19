import { execFileSync } from "node:child_process";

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
