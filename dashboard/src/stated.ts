import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { decidedBy } from "../../core/src/decided-by.ts";
import { PIPELINE } from "../../core/src/runner/queue.ts";

export const AS_STATED =
  "once the person said so in the chat; it is written to the store's record of stated decisions with this session's name";

export type Stated = { at: string; by: string; decision: string; named: string[] };

const statedPath = (store: string) => join(store, PIPELINE, "stated-decisions.jsonl");

export function recordStated(store: string, agentTask: string | undefined, decision: string, named: string[]) {
  const stated: Stated = { at: new Date().toISOString(), by: decidedBy(agentTask), decision, named };
  appendFileSync(statedPath(store), `${JSON.stringify(stated)}\n`);
}

export const readStated = (store: string): Stated[] =>
  existsSync(statedPath(store))
    ? readFileSync(statedPath(store), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Stated)
    : [];
