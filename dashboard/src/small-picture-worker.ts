import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { parentPort } from "node:worker_threads";
import { writeFileAtomic } from "../../core/src/runner/files.ts";
import { keepWithin } from "./keep-within.ts";
import type { Shrinking } from "./small-pictures.ts";
import { thumbnail } from "./thumbnail.ts";

const MOST_BYTES_KEPT = 256 * 1024 * 1024;
const WRITES_BETWEEN_CLEANUPS = 50;
let written = 0;

function keep(path: string, small: Buffer) {
  try {
    writeFileAtomic(path, small);
    if (written++ % WRITES_BETWEEN_CLEANUPS === 0) keepWithin(dirname(path), MOST_BYTES_KEPT);
  } catch (error) {
    console.error(error);
  }
}

function shrink({ source, width, kept }: Shrinking): Buffer | undefined {
  try {
    const original = readFileSync(source);
    const small = thumbnail(original, width);
    if (small === original) return undefined;
    keep(kept, small);
    return small;
  } catch {
    return undefined;
  }
}

parentPort?.on("message", (job: Shrinking) => parentPort?.postMessage({ kept: job.kept, small: shrink(job) }));
