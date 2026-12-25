import type { Proposal } from "../../core/src/schema/references.ts";
import { dismissProposals } from "../../core/src/references/proposals.ts";
import { Refusal } from "../../core/src/runner/queue.ts";
import type { Command } from "./cli.ts";
import { Refused } from "./review.ts";
import { storeOf } from "./scope.ts";
import { AS_STATED, recordStated } from "./stated.ts";

async function dismissed(store: string, ids: string[], family: string | undefined) {
  try {
    return await dismissProposals(store, family === undefined ? { ids } : { family });
  } catch (error) {
    if (error instanceof Refusal) throw new Refusal(`${error.message}: nothing was dismissed`, error.details);
    throw error;
  }
}

export const DISMISS_COMMAND: Record<string, Command> = {
  "asset dismiss": {
    usage: "asset dismiss [ID...]",
    help: `dismiss the wanted assets with these IDs, or with --family TEXT every one of a family, ${AS_STATED}. Nothing is deleted: asset proposals still lists them, as dismissed. When one ID is refused, none is dismissed`,
    run: async ({ args: ids, values, scope }) => {
      const family = values.family?.trim();
      if (ids.length > 0 === (values.family !== undefined) || family === "")
        throw new Refused(400, "asset dismiss takes the IDs of wanted assets, or --family TEXT for a whole family");
      const { agentTask } = scope();
      const store = storeOf(scope());
      const answer = await dismissed(store, ids, family);
      recordStated(
        store,
        agentTask,
        "asset dismiss",
        answer.dismissed.map(({ id }) => id),
      );
      return answer;
    },
    line: ({ dismissed: rows }: { dismissed: Proposal[] }) => `dismissed: ${rows.map(({ name }) => name).join(", ")}`,
  },
};
