import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { cacheRoot } from "../../core/src/compat.ts";

export type Shrinking = { source: string; width: number; kept: string };

const WORKERS = 4;
const workers: (Worker | undefined)[] = [];
const waiting = new Map<
  string,
  { worker: Worker; answer: Promise<Buffer | undefined>; settle: (small?: Buffer) => void }
>();
let sent = 0;

export const thumbnailFolder = () => join(cacheRoot(), "thumbnails");

function startWorker(at: number): Worker {
  const worker = new Worker(new URL("./small-picture-worker.ts", import.meta.url));
  worker.unref();
  worker.on("message", ({ kept, small }: { kept: string; small?: Uint8Array }) =>
    waiting.get(kept)?.settle(small && Buffer.from(small)),
  );
  worker.on("error", console.error);
  worker.on("exit", () => {
    workers[at] = undefined;
    for (const job of waiting.values()) if (job.worker === worker) job.settle();
  });
  workers[at] = worker;
  return worker;
}

function shrunk(job: Shrinking): Promise<Buffer | undefined> {
  const underWay = waiting.get(job.kept);
  if (underWay) return underWay.answer;
  const at = sent++ % WORKERS;
  const worker = workers[at] ?? startWorker(at);
  const { promise, resolve } = Promise.withResolvers<Buffer | undefined>();
  const settle = (small?: Buffer) => {
    waiting.delete(job.kept);
    resolve(small);
  };
  waiting.set(job.kept, { worker, answer: promise, settle });
  worker.postMessage(job);
  return promise;
}

export function versionOf(source: string, width: number): string {
  const { ino, size, mtimeNs, ctimeNs } = statSync(source, { bigint: true });
  return createHash("sha256").update([source, ino, size, mtimeNs, ctimeNs, width].join("|")).digest("hex");
}

export async function smallPicture(source: string, width: number, version: string): Promise<Buffer> {
  const kept = join(thumbnailFolder(), `${version}.png`);
  const known = await readFile(kept).catch(() => undefined);
  return known ?? (await shrunk({ source, width, kept })) ?? (await readFile(source));
}
