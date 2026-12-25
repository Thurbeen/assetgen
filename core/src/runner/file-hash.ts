import { createHash } from "node:crypto";
import { readFileSync, type Stats, statSync } from "node:fs";

type Kept = { size: number; mtimeMs: number; ctimeMs: number; ino: number; sha256: string };

const kept = new Map<string, Kept>();
let keeping = 0;
let computed = 0;

export const fileHashesComputed = () => computed;

export function keepingHashesOfUnchangedFiles<T>(read: () => T): T {
  keeping++;
  try {
    return read();
  } finally {
    keeping--;
  }
}

const SETTLED_AFTER_MS = 2000;

const settled = (file: Stats, at: number) => at - Math.max(file.mtimeMs, file.ctimeMs) > SETTLED_AFTER_MS;

function statOf(path: string): Stats | undefined {
  try {
    return statSync(path, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

const unchanged = (was: Kept, now: Stats) =>
  was.size === now.size && was.mtimeMs === now.mtimeMs && was.ctimeMs === now.ctimeMs && was.ino === now.ino;

export function sha256OfFileSync(path: string): string | undefined {
  const readAt = Date.now();
  const now = statOf(path);
  if (!now) {
    kept.delete(path);
    return undefined;
  }
  const was = keeping ? kept.get(path) : undefined;
  if (was && unchanged(was, now)) return was.sha256;
  computed++;
  const sha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
  if (keeping && settled(now, readAt))
    kept.set(path, { size: now.size, mtimeMs: now.mtimeMs, ctimeMs: now.ctimeMs, ino: now.ino, sha256 });
  return sha256;
}
