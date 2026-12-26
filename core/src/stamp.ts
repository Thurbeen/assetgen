import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { crc32 } from "node:zlib";
import { NAME } from "./compat.ts";

export type Stamp = {
  run: string;
  round: string;
  stage: string;
  asset: string;
  job_key: string;
  params_sha256: string;
  tool: { name: string; version: string };
  tool_versions: Record<string, string>;
};

type Format = {
  head: (path: string) => Buffer;
  read: (bytes: Buffer) => unknown;
  write: (bytes: Buffer, stamp: Stamp) => Buffer;
};

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_TEXT = "tEXt";
const PNG_END = "IEND";
const GLB_MAGIC = 0x46546c67;
const GLB_JSON = 0x4e4f534a;
const GLB_HEADER_BYTES = 12;
const GLB_CHUNK_HEADER_BYTES = 8;

class NotTheFormat extends Error {}

type PngChunk = { type: string; data: Buffer; bytes: Buffer };

function pngChunks(bytes: Buffer): PngChunk[] {
  if (bytes.length < PNG_SIGNATURE.length || !bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE))
    throw new NotTheFormat();
  const chunks: PngChunk[] = [];
  for (let at = PNG_SIGNATURE.length; at < bytes.length; ) {
    if (at + 12 > bytes.length) throw new NotTheFormat();
    const length = bytes.readUInt32BE(at);
    const end = at + 12 + length;
    if (end > bytes.length) throw new NotTheFormat();
    const type = bytes.toString("latin1", at + 4, at + 8);
    chunks.push({ type, data: bytes.subarray(at + 8, at + 8 + length), bytes: bytes.subarray(at, end) });
    at = end;
    if (type === PNG_END) break;
  }
  if (chunks.at(-1)?.type !== PNG_END) throw new NotTheFormat();
  return chunks;
}

const keywordOf = (data: Buffer) => data.toString("latin1", 0, Math.max(data.indexOf(0), 0));

const asciiJson = (value: unknown) =>
  JSON.stringify(value).replace(/[\u007f-\uffff]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);

function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

const png: Format = {
  head: (path) => readFileSync(path),
  read(bytes) {
    const chunk = pngChunks(bytes).find((c) => c.type === PNG_TEXT && keywordOf(c.data) === NAME);
    return chunk ? JSON.parse(chunk.data.toString("latin1", NAME.length + 1)) : undefined;
  },
  write(bytes, stamp) {
    const kept = pngChunks(bytes).filter((c) => !(c.type === PNG_TEXT && keywordOf(c.data) === NAME));
    const text = pngChunk(PNG_TEXT, Buffer.from(`${NAME}\0${asciiJson(stamp)}`, "latin1"));
    return Buffer.concat([PNG_SIGNATURE, ...kept.flatMap((c) => (c.type === PNG_END ? [text, c.bytes] : [c.bytes]))]);
  },
};

type Gltf = { asset?: { extras?: Record<string, unknown> } & Record<string, unknown> };

function glbParts(bytes: Buffer): { json: Gltf; rest: Buffer } {
  if (bytes.length < GLB_HEADER_BYTES + GLB_CHUNK_HEADER_BYTES || bytes.readUInt32LE(0) !== GLB_MAGIC)
    throw new NotTheFormat();
  const length = bytes.readUInt32LE(GLB_HEADER_BYTES);
  const end = GLB_HEADER_BYTES + GLB_CHUNK_HEADER_BYTES + length;
  if (bytes.readUInt32LE(GLB_HEADER_BYTES + 4) !== GLB_JSON || end > bytes.length) throw new NotTheFormat();
  const json = JSON.parse(bytes.toString("utf8", GLB_HEADER_BYTES + GLB_CHUNK_HEADER_BYTES, end)) as Gltf;
  if (typeof json?.asset !== "object" || json.asset === null) throw new NotTheFormat();
  return { json, rest: bytes.subarray(end) };
}

function glbHead(path: string): Buffer {
  const fd = openSync(path, "r");
  try {
    const header = Buffer.alloc(GLB_HEADER_BYTES + GLB_CHUNK_HEADER_BYTES);
    const got = readSync(fd, header, 0, header.length, 0);
    if (got < header.length) throw new NotTheFormat();
    const size = Math.min(header.length + header.readUInt32LE(GLB_HEADER_BYTES), fstatSync(fd).size);
    const head = Buffer.alloc(size);
    readSync(fd, head, 0, size, 0);
    return head;
  } finally {
    closeSync(fd);
  }
}

const glb: Format = {
  head: glbHead,
  read(bytes) {
    return glbParts(bytes).json.asset?.extras?.[NAME];
  },
  write(bytes, stamp) {
    const { json, rest } = glbParts(bytes);
    const asset = json.asset ?? {};
    json.asset = { ...asset, extras: { ...asset.extras, [NAME]: stamp } };
    const text = Buffer.from(JSON.stringify(json), "utf8");
    const padded = Buffer.concat([text, Buffer.alloc((4 - (text.length % 4)) % 4, 0x20)]);
    const header = Buffer.alloc(GLB_HEADER_BYTES + GLB_CHUNK_HEADER_BYTES);
    header.writeUInt32LE(GLB_MAGIC, 0);
    header.writeUInt32LE(bytes.readUInt32LE(4), 4);
    header.writeUInt32LE(header.length + padded.length + rest.length, 8);
    header.writeUInt32LE(padded.length, GLB_HEADER_BYTES);
    header.writeUInt32LE(GLB_JSON, GLB_HEADER_BYTES + 4);
    return Buffer.concat([header, padded, rest]);
  },
};

const FORMATS: Record<string, Format> = { ".png": png, ".glb": glb };

const formatOf = (path: string) => FORMATS[/\.[^./]+$/.exec(path)?.[0].toLowerCase() ?? ""];

export const carriesStamps = (path: string) => formatOf(path) !== undefined;

function attempt<T>(work: () => T): T | undefined {
  try {
    return work();
  } catch (error) {
    if (error instanceof NotTheFormat || error instanceof SyntaxError || error instanceof RangeError) return undefined;
    throw error;
  }
}

export const glbIn = (path: string): { json: Gltf; binaryAt: number } | undefined =>
  attempt(() => {
    const head = glbHead(path);
    return { json: glbParts(head).json, binaryAt: head.length + GLB_CHUNK_HEADER_BYTES };
  });

export const gltfIn = (path: string): Gltf | undefined => glbIn(path)?.json;

export function stampedBytes(path: string, stamp: Stamp): Buffer | undefined {
  const format = formatOf(path);
  return format && attempt(() => format.write(readFileSync(path), stamp));
}

export function stampFile(path: string, stamp: Stamp): boolean {
  const stamped = stampedBytes(path, stamp);
  if (stamped) writeFileSync(path, stamped);
  return stamped !== undefined;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

const isStamp = (value: unknown): value is Stamp =>
  isRecord(value) &&
  ["run", "round", "stage", "asset", "job_key", "params_sha256"].every((field) => typeof value[field] === "string") &&
  isRecord(value.tool) &&
  typeof value.tool.name === "string" &&
  typeof value.tool.version === "string" &&
  isRecord(value.tool_versions) &&
  Object.values(value.tool_versions).every((version) => typeof version === "string");

export function readStamp(path: string): Stamp | undefined {
  const format = formatOf(path);
  if (!format || !existsSync(path)) return undefined;
  const found = attempt(() => format.read(format.head(path)));
  return isStamp(found) ? found : undefined;
}
