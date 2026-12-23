import sharp from "sharp";
import { Refusal } from "../runner/queue.ts";
import type { Picture } from "../schema/references.ts";

export const MAX_REFERENCE_BYTES = 20 * 1024 * 1024;
export const MAX_SIDE = 8192;
export const MAX_PIXELS = 40_000_000;
export const MAX_FRAMES = 400;
export const MAX_ANIMATION_PIXELS = 400_000_000;
export const STILL_SIDE = 512;
export const STILLS_PER_ANIMATION = 3;

const FRAMES_COMPARED = 24;
const SKETCH_SIDE = 16;
const DECODE_SECONDS = 20;

type ImageType = Picture["type"];

const ascii = (bytes: Uint8Array, from: number, to: number) => Buffer.from(bytes.subarray(from, to)).toString("latin1");

export const EXTENSIONS: Record<ImageType, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

export function typeOf(bytes: Uint8Array): ImageType | undefined {
  if (ascii(bytes, 0, 8) === "\x89PNG\r\n\x1a\n") return "image/png";
  if (ascii(bytes, 0, 3) === "\xff\xd8\xff") return "image/jpeg";
  if (["GIF87a", "GIF89a"].includes(ascii(bytes, 0, 6))) return "image/gif";
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP") return "image/webp";
  return undefined;
}

export type Inspected = {
  type: ImageType;
  bytes: number;
  width: number;
  height: number;
  frames: number;
  stills: Uint8Array[];
};

const opened = (bytes: Uint8Array, page = 0) =>
  sharp(bytes, { page, pages: 1, limitInputPixels: MAX_PIXELS, failOn: "error" }).timeout({ seconds: DECODE_SECONDS });

const stillOf = (bytes: Uint8Array, page: number): Promise<Uint8Array> =>
  opened(bytes, page)
    .autoOrient()
    .resize(STILL_SIDE, STILL_SIDE, { fit: "inside", withoutEnlargement: true })
    .flatten({ background: "#ffffff" })
    .toColourspace("srgb")
    .png()
    .toBuffer();

async function sketchesOf(bytes: Uint8Array): Promise<Uint8Array[]> {
  const { data, info } = await sharp(bytes, { pages: -1, limitInputPixels: MAX_ANIMATION_PIXELS, failOn: "error" })
    .timeout({ seconds: DECODE_SECONDS })
    .resize(SKETCH_SIDE, SKETCH_SIDE, { fit: "fill" })
    .flatten({ background: "#ffffff" })
    .toColourspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });
  const size = SKETCH_SIDE * SKETCH_SIDE * info.channels;
  return Array.from({ length: data.length / size }, (_, page) => data.subarray(page * size, (page + 1) * size));
}

const distance = (a: Uint8Array, b: Uint8Array) =>
  a.reduce((sum, value, at) => sum + (value - (b[at] as number)) ** 2, 0);

const indexOfLeast = (scores: number[]) => scores.indexOf(Math.min(...scores));
const indexOfMost = (scores: number[]) => scores.indexOf(Math.max(...scores));

export function representativeFrames(sketches: Uint8Array[], wanted: number): number[] {
  const typical = indexOfLeast(
    sketches.map((sketch) => sketches.reduce((sum, other) => sum + distance(sketch, other), 0)),
  );
  const chosen = [typical];
  while (chosen.length < wanted) {
    const apart = sketches.map((sketch) =>
      Math.min(...chosen.map((at) => distance(sketch, sketches[at] as Uint8Array))),
    );
    const next = indexOfMost(apart);
    if (apart[next] === 0) break;
    chosen.push(next);
  }
  return chosen;
}

const spread = (frames: number) => {
  const compared = Math.min(frames, FRAMES_COMPARED);
  return Array.from({ length: compared }, (_, at) => Math.floor((at * frames) / compared));
};

async function animationStills(bytes: Uint8Array, frames: number): Promise<Uint8Array[]> {
  const pages = spread(frames);
  const all = await sketchesOf(bytes);
  const sketches = pages.map((page) => all[page] as Uint8Array);
  const stills: Uint8Array[] = [];
  for (const at of representativeFrames(sketches, STILLS_PER_ANIMATION))
    stills.push(await stillOf(bytes, pages[at] as number));
  return stills;
}

const megabytes = (bytes: number) => Math.ceil((bytes / 1024 / 1024) * 10) / 10;

export const tooLarge = (size?: number) =>
  new Refusal(
    `the file is ${size === undefined ? "too large" : `${megabytes(size)} MB`}: at most ${megabytes(MAX_REFERENCE_BYTES)} MB`,
    { code: "too-large", ...(size === undefined ? {} : { size }), limit: MAX_REFERENCE_BYTES },
  );

const notAnImage = (message: string) => new Refusal(message, { code: "not-an-image" });

let decoding: Promise<unknown> = Promise.resolve();

export function inspectImage(bytes: Uint8Array): Promise<Inspected> {
  const inspected = decoding.then(() => decoded(bytes));
  decoding = inspected.catch(() => {});
  return inspected;
}

async function decoded(bytes: Uint8Array): Promise<Inspected> {
  if (bytes.length > MAX_REFERENCE_BYTES) throw tooLarge(bytes.length);
  const type = typeOf(bytes);
  if (!type) throw notAnImage("the file is not a PNG, JPEG, WebP or GIF image");
  try {
    const { width, height, pages = 1 } = await opened(bytes).metadata();
    if (width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_PIXELS)
      throw new Refusal(
        `the image is ${width} × ${height}: at most ${MAX_SIDE} a side and ${MAX_PIXELS / 1e6} megapixels`,
        {
          code: "too-many-pixels",
          width,
          height,
          limit: MAX_PIXELS,
        },
      );
    if (pages > MAX_FRAMES)
      throw new Refusal(`the animation has ${pages} frames: at most ${MAX_FRAMES}`, {
        code: "too-many-frames",
        count: pages,
        limit: MAX_FRAMES,
      });
    if (width * height * pages > MAX_ANIMATION_PIXELS)
      throw new Refusal(
        `the animation is ${pages} frames of ${width} × ${height}: use fewer frames or a smaller picture`,
        {
          code: "too-many-pixels",
          width,
          height,
          count: pages,
          limit: MAX_ANIMATION_PIXELS,
        },
      );
    const stills = pages > 1 ? await animationStills(bytes, pages) : [await stillOf(bytes, 0)];
    return { type, bytes: bytes.length, width, height, frames: pages, stills };
  } catch (error) {
    if (error instanceof Refusal) throw error;
    throw notAnImage(`the image cannot be read: ${(error as Error).message.split("\n")[0]}`);
  }
}
