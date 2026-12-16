import { convertIndexedToRgb, decode, type DecodedPng, encode } from "fast-png";
import { JobFailure } from "../../runner/transport.ts";
import { BICUBIC, BILINEAR, type Pixels, resample } from "./resample.ts";

const RGB = 3;
const RGBA = 4;
const MEAN = [0.485, 0.456, 0.406] as const;
const DEVIATION = [0.229, 0.224, 0.225] as const;

export function decodeRgb(bytes: Uint8Array, name: string): Pixels {
  let png: DecodedPng;
  try {
    png = decode(bytes);
  } catch (error) {
    throw new JobFailure(`the input ${name} is not a PNG image this stage can decode: ${(error as Error).message}`);
  }
  const source = png.palette ? convertIndexedToRgb(png) : png.data;
  const pixels = png.width * png.height;
  const channels = source.length / pixels;
  const shift = png.palette ? 0 : png.depth - 8;
  if (shift !== 0 && shift !== 8)
    throw new JobFailure(`the input ${name} has ${png.depth} bits per channel; only 8 and 16 are read`);
  const grey = channels <= 2;
  const data = new Uint8Array(pixels * RGB);
  for (let pixel = 0; pixel < pixels; pixel++)
    for (let channel = 0; channel < RGB; channel++)
      data[pixel * RGB + channel] = (source[pixel * channels + (grey ? 0 : channel)] as number) >> shift;
  return { width: png.width, height: png.height, channels: RGB, data };
}

export function modelInput(image: Pixels, size: number): Float32Array {
  const { data } = resample(image, size, size, BILINEAR);
  const plane = size * size;
  const input = new Float32Array(RGB * plane);
  for (let pixel = 0; pixel < plane; pixel++)
    for (let channel = 0; channel < RGB; channel++)
      input[channel * plane + pixel] =
        ((data[pixel * RGB + channel] as number) / 255 - (MEAN[channel] as number)) / (DEVIATION[channel] as number);
  return input;
}

export function matteOf(logits: Float32Array, size: number, width: number, height: number): Uint8Array {
  const alpha = Uint8Array.from(logits, (logit) => Math.trunc(255 / (1 + Math.exp(-logit))));
  return resample({ width: size, height: size, channels: 1, data: alpha }, width, height, BICUBIC).data;
}

export const encodeMatte = (alpha: Uint8Array, width: number, height: number): Uint8Array =>
  encode({ width, height, data: alpha, channels: 1, depth: 8 });

export function encodeCutout(image: Pixels, alpha: Uint8Array): Uint8Array {
  const data = new Uint8Array(image.width * image.height * RGBA);
  for (let pixel = 0; pixel < alpha.length; pixel++) {
    data.set(image.data.subarray(pixel * RGB, pixel * RGB + RGB), pixel * RGBA);
    data[pixel * RGBA + RGB] = alpha[pixel] as number;
  }
  return encode({ width: image.width, height: image.height, data, channels: RGBA, depth: 8 });
}
