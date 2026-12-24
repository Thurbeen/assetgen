import { readFileSync } from "node:fs";
import { Refusal } from "../../core/src/runner/queue.ts";

export function jsonFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Refusal(`cannot read the file ${path}: ${(error as Error).message}`);
  }
}
