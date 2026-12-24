export const OWNER = "owner";

export const decidedBy = (agentTask: string | undefined): string =>
  agentTask === undefined ? OWNER : `${OWNER}, through ${agentTask}`;
