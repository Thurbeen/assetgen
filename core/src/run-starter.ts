import type { Starter } from "./rental/allowance.ts";

export const RUN_STARTED_BY = "THURCAST_RUN_STARTED_BY";
export const COMMAND_LINE_AGENT = "an agent on the command line";

export const agentNamed = (name: string): Starter => ({ kind: "agent", name });

export function takeRunStarter(env: NodeJS.ProcessEnv): string | undefined {
  const who = env[RUN_STARTED_BY];
  delete env[RUN_STARTED_BY];
  return who || undefined;
}
