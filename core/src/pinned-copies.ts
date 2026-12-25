import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { newFileIn } from "./bulk.ts";
import { sha256Of } from "./references/library.ts";
import { writeFileAtomic } from "./runner/files.ts";
import { Refusal } from "./runner/queue.ts";
import type { PinnedFile } from "./workers/klein/style.ts";

type Copy = { file: string; bytes: Buffer };
export type Pinned = { pin: PinnedFile; copies: Copy[] };

export function bytesOf(path: string): Buffer {
  try {
    return readFileSync(path);
  } catch (error) {
    throw new Refusal(`cannot read the file ${path}: ${(error as Error).message}`);
  }
}

export function copied(path: string, bytes: Buffer): Pinned {
  const sha256 = sha256Of(bytes);
  const file = `references/${sha256.slice(0, 16)}${extname(path).toLowerCase()}`;
  return { pin: { file, sha256 }, copies: [{ file, bytes }] };
}

export const pinsOf = (given: Record<string, Pinned>): Record<string, PinnedFile> =>
  Object.fromEntries(Object.entries(given).map(([input, { pin }]) => [input, pin]));

export function keepCopies(store: string, asset: string, given: Record<string, Pinned>) {
  for (const { file, bytes } of Object.values(given).flatMap(({ copies }) => copies))
    writeFileAtomic(newFileIn(store, `${asset}/${file}`), bytes);
}
