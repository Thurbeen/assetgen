import { readFileSync } from "node:fs";
import { Refusal } from "../../core/src/runner/queue.ts";
import { typedValue } from "../../core/src/typed-value.ts";
import { Refused } from "./review.ts";

export const wrongUsage = (message: string): never => {
  throw new Refused(400, message);
};

export function edits(
  sets: string[],
  { asTyped = () => false }: { asTyped?: () => boolean } = {},
): Record<string, unknown> {
  return Object.fromEntries(
    sets.map((set) => {
      const at = set.indexOf("=");
      if (at < 1) return wrongUsage(`--set ${set}: write KEY=VALUE`);
      return [set.slice(0, at), typedValue(set.slice(at + 1), { asTyped: asTyped() })];
    }),
  );
}

export function jsonFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Refusal(`cannot read the file ${path}: ${(error as Error).message}`);
  }
}
