import { statSync } from "node:fs";
import { gltfIn } from "./stamp.ts";

type Animated = { animations?: { name?: string }[] };

export const clipNames = (clips: { name?: string }[]): string[] =>
  clips.map(({ name }, index) => name || `clip ${index + 1}`);

const known = new Map<string, { version: string; names: string[] }>();

export function clipsOfModel(path: string): string[] {
  const file = statSync(path, { throwIfNoEntry: false });
  if (!file) return [];
  const version = `${file.mtimeMs}:${file.size}`;
  const before = known.get(path);
  if (before?.version === version) return before.names;
  const names = clipNames((gltfIn(path) as Animated | undefined)?.animations ?? []);
  known.set(path, { version, names });
  return names;
}
