import { OWNER } from "./decided-by.ts";
import { Refusal } from "./runner/queue.ts";

export function chosenBy(agentTask: string | undefined, reason: string | undefined): string {
  if (agentTask === undefined) return OWNER;
  if (!reason?.trim())
    throw new Refusal(
      "this step is neither the picture nor the 3D result, so it is your own choice: say why with --comment; nothing changed",
    );
  return agentTask;
}
