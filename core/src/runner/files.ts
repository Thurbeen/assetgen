import { closeSync, copyFileSync, fsyncSync, mkdirSync, openSync, renameSync, writeSync } from "node:fs";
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

export function writeFileAtomic(path: string, content: string) {
  replaceThroughTemporary(path, (temporary) => {
    const descriptor = openSync(temporary, "w");
    try {
      writeSync(descriptor, content);
    } finally {
      closeSync(descriptor);
    }
  });
}

export const writeJsonAtomic = (path: string, document: unknown) => writeFileAtomic(path, `${JSON.stringify(document, null, 1)}\n`);

export function copyFileAtomic(from: string, to: string) {
  replaceThroughTemporary(to, (temporary) => copyFileSync(from, temporary));
}
