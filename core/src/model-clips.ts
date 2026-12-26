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

type Accessor = {
  bufferView?: number;
  byteOffset?: number;
  componentType?: number;
  count?: number;
  type?: string;
  normalized?: boolean;
  max?: number[];
  sparse?: object;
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
type ReadBytes = (at: number, length: number) => Buffer;

const COMPONENT_BYTES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const COMPONENTS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };

const at = <T>(list: T[] | undefined, index: number | undefined): T | undefined =>
  index === undefined ? undefined : list?.[index];

function keysIn(gltf: AnimatedModel, index: number | undefined, read: ReadBytes): (string | Buffer)[] {
  const accessor = at(gltf.accessors, index);
  const view = at(gltf.bufferViews, accessor?.bufferView);
  if (!accessor || !view) return [JSON.stringify(accessor ?? null)];
  const { componentType = 0, type = "", count = 0, normalized = false, sparse } = accessor;
  const size = count * (COMPONENT_BYTES[componentType] ?? 0) * (COMPONENTS[type] ?? 0);
  const shape = JSON.stringify([componentType, type, count, normalized, sparse ?? null]);
  return [shape, read((view.byteOffset ?? 0) + (accessor.byteOffset ?? 0), size)];
}

function keysOf(gltf: AnimatedModel, clip: Animation, read: ReadBytes): string {
  const channels = (clip?.channels ?? []).map(({ sampler, target }) => {
    const hash = createHash("sha256");
    const { input, output, interpolation = "LINEAR" } = at(clip?.samplers, sampler) ?? {};
    const moves = at(gltf.nodes, target?.node)?.name ?? target?.node ?? null;
    hash.update(JSON.stringify([moves, target?.path ?? null, interpolation]));
    for (const part of [...keysIn(gltf, input, read), ...keysIn(gltf, output, read)]) hash.update(part);
    return hash.digest("hex");
  });
  return createHash("sha256").update(channels.sort().join()).digest("hex");
}

function secondsOf({ accessors }: AnimatedModel, clip: Animation): number {
  const ends = (clip?.samplers ?? []).map(({ input }) => at(accessors, input)?.max?.[0] ?? 0);
  return Math.max(0, ...ends);
}

export function clipFactsOf(path: string): ClipFacts[] | null {
  const file = statSync(path, { throwIfNoEntry: false });
  const model = file && glbIn(path);
  if (!model) return null;
  const gltf = model.json as AnimatedModel;
  const clips = clipsIn(gltf) as Animation[];
  if (!clips.length) return [];
  const names = clipNames(clips);
  const opened = openSync(path, "r");
  try {
    const { size } = fstatSync(opened);
    const read: ReadBytes = (offset, length) => {
      const from = model.binaryAt + offset;
      const bytes = Buffer.alloc(Math.max(0, Math.min(length, size - from)));
      readSync(opened, bytes, 0, bytes.length, from);
      return bytes;
    };
    return clips.map((clip, index) => ({
      name: names[index] ?? "",
      seconds: secondsOf(gltf, clip),
      keys: keysOf(gltf, clip, read),
    }));
  } finally {
    closeSync(opened);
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
