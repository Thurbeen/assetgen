import { createHash } from "node:crypto";
import type { StageRecord } from "./documents.ts";

const LENGTH = 12;

export type Outputs = StageRecord["outputs"];
export type BeforeWriting = (outputs: Outputs) => void;

export const seenValue = (outputs: Outputs): string =>
  createHash("sha256").update(Object.values(outputs).toSorted().join("\n")).digest("hex").slice(0, LENGTH);

export const shortHashes = (hashes: string[]): string[] => hashes.map((sha256) => sha256.slice(0, LENGTH));
