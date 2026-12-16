import { convertIndexedToRgb, decode, type DecodedPng, encode } from "fast-png";
import { JobFailure } from "../runner/transport.ts";
import { type Kernel, type Pixels, resample } from "../stages/cutout/resample.ts";

export type { Pixels } from "../stages/cutout/resample.ts";
export type Colour = readonly [number, number, number];

export const RGB = 3;

const sinc = (x: number) => (x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x));

const LANCZOS_LOBES = 3;

export const LANCZOS: Kernel = {
  support: LANCZOS_LOBES,
  weight: (distance) => (Math.abs(distance) < LANCZOS_LOBES ? sinc(distance) * sinc(distance / LANCZOS_LOBES) : 0),
};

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

export const encodeRgb = (image: Pixels): Uint8Array =>
  encode({ width: image.width, height: image.height, data: image.data, channels: RGB, depth: 8 });

export function filled(width: number, height: number, colour: Colour): Pixels {
  const data = new Uint8Array(width * height * RGB);
  for (let pixel = 0; pixel < width * height; pixel++) data.set(colour, pixel * RGB);
  return { width, height, channels: RGB, data };
}

export const pixelAt = (image: Pixels, x: number, y: number): Colour => {
  const at = (y * image.width + x) * RGB;
  return [image.data[at] as number, image.data[at + 1] as number, image.data[at + 2] as number];
};

const RED_SHARE = 19595;
const GREEN_SHARE = 38470;
const BLUE_SHARE = 7471;
const HALF = 0x8000;

export const luminance = ([red, green, blue]: Colour): number =>
  (red * RED_SHARE + green * GREEN_SHARE + blue * BLUE_SHARE + HALF) >> 16;

export function greyOf(image: Pixels): Pixels {
  const data = new Uint8Array(image.width * image.height);
  for (let pixel = 0; pixel < data.length; pixel++)
    data[pixel] = luminance([
      image.data[pixel * RGB] as number,
      image.data[pixel * RGB + 1] as number,
      image.data[pixel * RGB + 2] as number,
    ]);
  return { width: image.width, height: image.height, channels: 1, data };
}

const blended = (over: number, under: number, share: number): number => {
  const sum = over * share + under * (255 - share) + 128;
  return ((sum >> 8) + sum) >> 8;
};

export function composite(over: Pixels, under: Pixels, mask: Pixels): Pixels {
  const data = new Uint8Array(over.data.length);
  for (let pixel = 0; pixel < mask.data.length; pixel++)
    for (let channel = 0; channel < RGB; channel++)
      data[pixel * RGB + channel] = blended(
        over.data[pixel * RGB + channel] as number,
        under.data[pixel * RGB + channel] as number,
        mask.data[pixel] as number,
      );
  return { ...over, data };
}

export function cropped(image: Pixels, left: number, top: number, right: number, bottom: number): Pixels {
  const [width, height] = [right - left, bottom - top];
  const data = new Uint8Array(width * height * RGB);
  for (let y = Math.max(top, 0); y < Math.min(bottom, image.height); y++)
    for (let x = Math.max(left, 0); x < Math.min(right, image.width); x++)
      data.set(pixelAt(image, x, y), ((y - top) * width + (x - left)) * RGB);
  return { width, height, channels: RGB, data };
}

export function pasted(canvas: Pixels, image: Pixels, left: number, top: number): Pixels {
  const data = Uint8Array.from(canvas.data);
  for (let y = Math.max(0, -top); y < Math.min(image.height, canvas.height - top); y++)
    for (let x = Math.max(0, -left); x < Math.min(image.width, canvas.width - left); x++)
      data.set(pixelAt(image, x, y), ((y + top) * canvas.width + (x + left)) * RGB);
  return { ...canvas, data };
}

export const resized = (image: Pixels, width: number, height: number, kernel: Kernel): Pixels =>
  resample(image, width, height, kernel);

export const roundHalfToEven = (value: number): number => {
  const floor = Math.floor(value);
  const fraction = value - floor;
  if (fraction !== 0.5) return Math.round(value);
  return floor % 2 === 0 ? floor : floor + 1;
};
