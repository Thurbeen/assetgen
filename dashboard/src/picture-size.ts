import { closeSync, openSync, readSync } from "node:fs";
import { fileIn } from "../../core/src/bulk.ts";
import type { Config } from "./config.ts";

export type PictureFile = { path: string; sha256: string };
type Size = { width: number | null; height: number | null };

const PNG_START = "89504e470d0a1a0a";
const PNG_SIZE_END = 24;
const UNKNOWN: Size = { width: null, height: null };
const sizes = new Map<string, Size>();

export const forgetPictureSizes = () => sizes.clear();

function sizeInHeader(path: string): Size {
  const header = Buffer.alloc(PNG_SIZE_END);
  const file = openSync(path, "r");
  try {
    const read = readSync(file, header, 0, PNG_SIZE_END, 0);
    return read === PNG_SIZE_END && header.toString("hex", 0, 8) === PNG_START
      ? { width: header.readUInt32BE(16), height: header.readUInt32BE(20) }
      : UNKNOWN;
  } finally {
    closeSync(file);
  }
}

function sizeOf(config: Config, { path, sha256 }: PictureFile): Size {
  const key = `${config.store}|${path}|${sha256}`;
  const known = sizes.get(key);
  if (known) return known;
  try {
    const size = sizeInHeader(fileIn(config.store, path));
    sizes.set(key, size);
    return size;
  } catch {
    return UNKNOWN;
  }
}

const widest = (sides: (number | null)[]) =>
  sides.length ? sides.reduce((most, side) => (most === null || side === null ? null : Math.max(most, side))) : null;

export function widestOf(config: Config, pictures: PictureFile[]): Size {
  const all = pictures.map((picture) => sizeOf(config, picture));
  return { width: widest(all.map(({ width }) => width)), height: widest(all.map(({ height }) => height)) };
}
