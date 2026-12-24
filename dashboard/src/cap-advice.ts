import { AGENT_CAP_REFUSED, OVER_THE_AGENT_CAP } from "../../core/src/estimate.ts";

const TAKES_HOLD = ["batch add", "final queue"];

export function withCapAdvice(command: string, message: string): string {
  if (!message.includes(AGENT_CAP_REFUSED)) return message;
  const now = TAKES_HOLD.includes(command)
    ? "the same command with --hold queues it for a person to release in the app"
    : "a person can do this in the app";
  const raise = message.includes(OVER_THE_AGENT_CAP) ? ", or raise rentals.agentCap in the store's settings" : "";
  return `${message}. To go on: ${now}${raise}`;
}
