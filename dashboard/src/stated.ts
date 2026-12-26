import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { decidedBy } from "../../core/src/decided-by.ts";
import type { Said } from "../../core/src/said.ts";
import { PIPELINE } from "../../core/src/runner/queue.ts";

export const AS_STATED =
  "once the person said so in the chat; it is written to the store's record of stated decisions with this session's name";

export type Stated = { at: string; by: string; decision: string; named: string[]; words?: string };

const statedPath = (store: string) => join(store, PIPELINE, "stated-decisions.jsonl");

export function recordStated(store: string, agentTask: string | undefined, decision: string, named: string[]) {
  append(store, { by: decidedBy(agentTask), decision, named });
}

export type WordsNotRecorded = { words_not_recorded?: string };

export function recordWords(store: string, { by, words }: Said, decision: string, named: string[]): WordsNotRecorded {
  try {
    if (words && named.length) append(store, { by, decision, named, words });
    return {};
  } catch (error) {
    return { words_not_recorded: (error as Error).message };
  }
}

export const wordsLost = ({ words_not_recorded: why }: WordsNotRecorded) =>
  why === undefined ? [] : [`the words of the person were not recorded: ${why}`];

function append(store: string, decided: Omit<Stated, "at">) {
  const stated: Stated = { at: new Date().toISOString(), ...decided };
  appendFileSync(statedPath(store), `${JSON.stringify(stated)}\n`);
}

export const readStated = (store: string): Stated[] =>
  existsSync(statedPath(store))
    ? readFileSync(statedPath(store), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Stated)
    : [];
