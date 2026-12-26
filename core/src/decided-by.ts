import { COMMAND_LINE_AGENT } from "./run-starter.ts";

export const OWNER = "owner";
export const AGENT_OUTSIDE_THE_PAGE = "an agent outside the dashboard page";

const AGENT = /^(?:Fleet Task|session) /;

export const isAnAgentsChoice = ({ by }: { by: string }): boolean =>
  AGENT.test(by) || by === COMMAND_LINE_AGENT || by === AGENT_OUTSIDE_THE_PAGE;

export const decidedBy = (agentTask: string | undefined): string =>
  agentTask === undefined ? OWNER : `${OWNER}, through ${agentTask}`;
