import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { glbIn, gltfIn } from "./stamp.ts";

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

export type Clip = { name: string; seconds: number };
export type ClipFacts = Clip & { keys: string };
export type Moved = {
  added: Clip[];
  replaced: { name: string; old: number; new: number }[];
  same: Clip[];
  removed: Clip[];
};

type Stored = { bufferView?: number; byteOffset?: number };
type Accessor = Stored & {
  componentType?: number;
  count?: number;
  type?: string;
  normalized?: boolean;
  max?: number[];
  sparse?: { count: number; indices: Stored & { componentType: number }; values: Stored };
};
type AnimatedModel = {
  accessors?: Accessor[];
  bufferViews?: { buffer?: number; byteOffset?: number }[];
  nodes?: { name?: string }[];
};
type Animation = {
  channels?: { sampler?: number; target?: { node?: number; path?: string } }[];
  samplers?: { input?: number; output?: number; interpolation?: string }[];
} | null;
type ReadBytes = (offset: number, length: number) => Buffer;
type KeysAt = (accessor: number | undefined) => string;

const COMPONENT_BYTES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const COMPONENTS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
const OWN_BUFFER = 0;
const MOST_KEY_BYTES = 128 * 1024 * 1024;

class NotReadable extends Error {}

const at = <T>(list: T[] | undefined, index: number | undefined): T | undefined =>
  index === undefined ? undefined : list?.[index];

function storedBytes(gltf: AnimatedModel, { bufferView, byteOffset = 0 }: Stored, size: number, read: ReadBytes) {
  if (bufferView === undefined) return "";
  const view = at(gltf.bufferViews, bufferView);
  if (!view || (view.buffer ?? OWN_BUFFER) !== OWN_BUFFER) throw new NotReadable();
  return read((view.byteOffset ?? 0) + byteOffset, size);
}

function keyReader(gltf: AnimatedModel, read: ReadBytes): KeysAt {
  const hashed = new Map<number | undefined, string>();
  const hashOf = (index: number | undefined): string => {
    const accessor = at(gltf.accessors, index);
    if (!accessor) return "";
    const { componentType = 0, type = "", count = 0, normalized = false, sparse } = accessor;
    const width = (COMPONENT_BYTES[componentType] ?? 0) * (COMPONENTS[type] ?? 0);
    const hash = createHash("sha256").update(JSON.stringify([componentType, type, count, normalized]));
    hash.update(storedBytes(gltf, accessor, count * width, read));
    if (sparse) {
      const indexBytes = COMPONENT_BYTES[sparse.indices.componentType] ?? 0;
      hash.update(JSON.stringify([sparse.count, sparse.indices.componentType]));
      hash.update(storedBytes(gltf, sparse.indices, sparse.count * indexBytes, read));
      hash.update(storedBytes(gltf, sparse.values, sparse.count * width, read));
    }
    return hash.digest("hex");
  };
  return (index) => {
    const found = hashed.get(index) ?? hashOf(index);
    hashed.set(index, found);
    return found;
  };
}

function keysOf({ nodes }: AnimatedModel, clip: Animation, keysAt: KeysAt): string {
  const channels = (clip?.channels ?? []).map(({ sampler, target }) => {
    const { input, output, interpolation = "LINEAR" } = at(clip?.samplers, sampler) ?? {};
    const moves = at(nodes, target?.node)?.name ?? target?.node ?? null;
    return JSON.stringify([moves, target?.path ?? null, interpolation, keysAt(input), keysAt(output)]);
  });
  return createHash("sha256").update(channels.sort().join("\n")).digest("hex");
}

function secondsOf({ accessors }: AnimatedModel, clip: Animation): number {
  const ends = (clip?.samplers ?? []).map(({ input }) => at(accessors, input)?.max?.[0] ?? 0);
  if (!ends.every(Number.isFinite)) throw new NotReadable();
  return ends.reduce((longest, end) => Math.max(longest, end), 0);
}

function readClips(path: string): ClipFacts[] {
  const model = glbIn(path);
  if (!model) throw new NotReadable();
  const gltf = model.json as AnimatedModel;
  const clips = clipsIn(gltf) as Animation[];
  if (!clips.length) return [];
  const names = clipNames(clips);
  const opened = openSync(path, "r");
  try {
    const { size } = fstatSync(opened);
    let left = MOST_KEY_BYTES;
    const keysAt = keyReader(gltf, (offset, length) => {
      left -= length;
      const from = model.binaryAt + offset;
      const isInFile = Number.isInteger(from) && offset >= 0 && length >= 0 && from + length <= size;
      if (!isInFile || left < 0) throw new NotReadable();
      const bytes = Buffer.alloc(length);
      if (readSync(opened, bytes, 0, length, from) < length) throw new NotReadable();
      return bytes;
    });
    return clips.map((clip, index) => ({
      name: names[index] ?? "",
      seconds: secondsOf(gltf, clip),
      keys: keysOf(gltf, clip, keysAt),
    }));
  } finally {
    closeSync(opened);
  }
}

export function clipFactsOf(path: string): ClipFacts[] | null {
  try {
    return readClips(path);
  } catch {
    return null;
  }
}

function byName(clips: ClipFacts[]): Map<string, ClipFacts> {
  const seen = new Map<string, number>();
  return new Map(
    clips.map((clip) => {
      const nth = (seen.get(clip.name) ?? 0) + 1;
      seen.set(clip.name, nth);
      return [JSON.stringify([clip.name, nth]), clip];
    }),
  );
}

export const shownClip = ({ name, seconds }: Clip): Clip => ({ name, seconds });

export function movedBetween(before: ClipFacts[], after: ClipFacts[]): Moved {
  const [old, now] = [byName(before), byName(after)];
  const pairs = [...now].flatMap(([key, clip]) => {
    const was = old.get(key);
    return was ? [{ was, clip }] : [];
  });
  return {
    added: [...now].filter(([key]) => !old.has(key)).map(([, clip]) => shownClip(clip)),
    replaced: pairs
      .filter(({ was, clip }) => was.keys !== clip.keys)
      .map(({ was, clip }) => ({ name: clip.name, old: was.seconds, new: clip.seconds })),
    same: pairs.filter(({ was, clip }) => was.keys === clip.keys).map(({ clip }) => shownClip(clip)),
    removed: [...old].filter(([key]) => !now.has(key)).map(([, clip]) => shownClip(clip)),
  };
}
