import { statSync } from "node:fs";
import { gltfIn } from "./stamp.ts";

const clipsIn = (gltf: object | undefined): unknown[] =>
  gltf && "animations" in gltf && Array.isArray(gltf.animations) ? gltf.animations : [];

const clipNames = (clips: unknown[]): string[] =>
  clips.map((clip, index) => (clip as { name?: string } | null)?.name || `clip ${index + 1}`);

const known = new Map<string, { version: string; names: string[] }>();

export function clipsOfModel(path: string): string[] {
  const file = statSync(path, { throwIfNoEntry: false });
  if (!file) return [];
  const version = `${file.mtimeMs}:${file.size}`;
  const before = known.get(path);
  if (before?.version === version) return before.names;
  const names = clipNames(clipsIn(gltfIn(path)));
  known.set(path, { version, names });
  return names;
}
