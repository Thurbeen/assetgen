import { readFileSync } from "node:fs";
import { convertIndexedToRgb, decode, type DecodedPng } from "fast-png";

export type Image = { name: string; width: number; height: number; rgba: Uint8Array };

export class ImageError extends Error {}

const RGBA = 4;
const OPAQUE = 255;

function channelsOf(png: DecodedPng, name: string): { data: ArrayLike<number>; channels: number; shift: number } {
  if (png.palette) {
    const data = convertIndexedToRgb(png);
    return { data, channels: data.length / (png.width * png.height), shift: 0 };
  }
  if (png.depth !== 8 && png.depth !== 16)
    throw new ImageError(`${name} has ${png.depth} bits per channel; only 8 and 16 are read`);
  if (png.transparency) throw new ImageError(`${name} marks one colour as transparent; only an alpha channel is read`);
  return { data: png.data, channels: png.channels, shift: png.depth - 8 };
}

export function decodePng(bytes: Uint8Array, name: string): Image {
  let png: DecodedPng;
  try {
    png = decode(bytes);
  } catch (error) {
    throw new ImageError(`${name} is not a PNG image this reader can decode: ${(error as Error).message}`);
  }
  const { data, channels, shift } = channelsOf(png, name);
  const rgba = new Uint8Array(png.width * png.height * RGBA);
  const grey = channels <= 2;
  const hasAlpha = channels === 2 || channels === 4;
  for (let pixel = 0; pixel < png.width * png.height; pixel++) {
    const at = (channel: number) => (data[pixel * channels + channel] ?? 0) >> shift;
    rgba[pixel * RGBA] = at(0);
    rgba[pixel * RGBA + 1] = at(grey ? 0 : 1);
    rgba[pixel * RGBA + 2] = at(grey ? 0 : 2);
    rgba[pixel * RGBA + 3] = hasAlpha ? at(channels - 1) : OPAQUE;
  }
  return { name, width: png.width, height: png.height, rgba };
}

export function readPng(file: string): Image {
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(file);
  } catch (error) {
    throw new ImageError(`${file} cannot be read: ${(error as NodeJS.ErrnoException).code ?? String(error)}`);
  }
  return decodePng(bytes, file);
}
