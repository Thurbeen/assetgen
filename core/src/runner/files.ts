import { closeSync, copyFileSync, fsyncSync, mkdirSync, openSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

function syncPath(path: string) {
  const descriptor = openSync(path, "r");
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function replaceThroughTemporary(path: string, fill: (temporary: string) => void) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
  fill(temporary);
  syncPath(temporary);
  renameSync(temporary, path);
  syncPath(dirname(path));
}

export function writeFileAtomic(path: string, content: string | Uint8Array) {
  replaceThroughTemporary(path, (temporary) => writeFileSync(temporary, content));
}

export const own = <Value>(map: Record<string, Value>, name: string): Value | undefined =>
  Object.hasOwn(map, name) ? map[name] : undefined;

export const writeJsonAtomic = (path: string, document: unknown) =>
  writeFileAtomic(path, `${JSON.stringify(document, null, 1)}\n`);

export function copyFileAtomic(from: string, to: string) {
  replaceThroughTemporary(to, (temporary) => copyFileSync(from, temporary));
}
