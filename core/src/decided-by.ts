import { COMMAND_LINE_AGENT } from "./run-starter.ts";

export const OWNER = "owner";
export const AGENT_OUTSIDE_THE_PAGE = "an agent outside the dashboard page";

const AGENT = /^(?:Fleet Task|session) /;

export const isAnAgentsChoice = ({ by }: { by: string }): boolean =>
  AGENT.test(by) || by === COMMAND_LINE_AGENT || by === AGENT_OUTSIDE_THE_PAGE;

const THROUGH_AN_AGENT = `${OWNER}, through `;

export function saidAs({ by, words }: { by: string; words?: string }): string | undefined {
  if (words) return `“${words}”`;
  return by.startsWith(THROUGH_AN_AGENT) ? "words not recorded" : undefined;
}

export const decidedBy = (agentTask: string | undefined): string =>
  agentTask === undefined ? OWNER : `${OWNER}, through ${agentTask}`;
