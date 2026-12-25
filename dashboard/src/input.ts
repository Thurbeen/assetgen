import { readFileSync } from "node:fs";
import { Refusal } from "../../core/src/runner/queue.ts";
import { Refused } from "./review.ts";

export const wrongUsage = (message: string): never => {
  throw new Refused(400, message);
};

const isWrittenAs = (parsed: unknown, value: string) => typeof parsed !== "string" && JSON.stringify(parsed) === value;

export function edits(
  sets: string[],
  { asTyped = () => false }: { asTyped?: () => boolean } = {},
): Record<string, unknown> {
  return Object.fromEntries(
    sets.map((set) => {
      const at = set.indexOf("=");
      if (at < 1) return wrongUsage(`--set ${set}: write KEY=VALUE`);
      const value = set.slice(at + 1);
      try {
        const parsed: unknown = JSON.parse(value);
        return [set.slice(0, at), !isWrittenAs(parsed, value) && asTyped() ? value : parsed];
      } catch {
        return [set.slice(0, at), value];
      }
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
