export type Kernel = { support: number; weight: (distance: number) => number };

export const BILINEAR: Kernel = { support: 1, weight: (distance) => Math.max(0, 1 - Math.abs(distance)) };

const BICUBIC_SHARPNESS = -0.5;

export const BICUBIC: Kernel = {
  support: 2,
  weight: (distance) => {
    const x = Math.abs(distance);
    if (x < 1) return ((BICUBIC_SHARPNESS + 2) * x - (BICUBIC_SHARPNESS + 3)) * x * x + 1;
    if (x < 2) return (((x - 5) * x + 8) * x - 4) * BICUBIC_SHARPNESS;
    return 0;
  },
};

const FIXED_POINT_ONE = 2 ** 22;

type Window = { first: number; weights: Float64Array };

function windowsOf(from: number, to: number, kernel: Kernel): Window[] {
  const scale = from / to;
  const stretch = Math.max(scale, 1);
  const support = kernel.support * stretch;
  return Array.from({ length: to }, (_, target) => {
    const centre = (target + 0.5) * scale;
    const first = Math.max(0, Math.trunc(centre - support + 0.5));
    const end = Math.min(from, Math.trunc(centre + support + 0.5));
    const weights = Float64Array.from({ length: end - first }, (_, offset) =>
      kernel.weight((first + offset - centre + 0.5) / stretch),
    );
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    return {
      first,
      weights: weights.map((weight) => Math.trunc((weight / total) * FIXED_POINT_ONE + Math.sign(weight) * 0.5)),
    };
  });
}

const toByte = (fixedPointSum: number) =>
  Math.min(255, Math.max(0, Math.floor((fixedPointSum + FIXED_POINT_ONE / 2) / FIXED_POINT_ONE)));

function alongRows(
  data: Uint8Array,
  width: number,
  height: number,
  channels: number,
  toWidth: number,
  kernel: Kernel,
): Uint8Array {
  const windows = windowsOf(width, toWidth, kernel);
  const out = new Uint8Array(toWidth * height * channels);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < toWidth; x++) {
      const { first, weights } = windows[x] as Window;
      for (let channel = 0; channel < channels; channel++) {
        let sum = 0;
        for (let tap = 0; tap < weights.length; tap++)
          sum += (data[(y * width + first + tap) * channels + channel] as number) * (weights[tap] as number);
        out[(y * toWidth + x) * channels + channel] = toByte(sum);
      }
    }
  return out;
}

function alongColumns(
  data: Uint8Array,
  width: number,
  height: number,
  channels: number,
  toHeight: number,
  kernel: Kernel,
): Uint8Array {
  const windows = windowsOf(height, toHeight, kernel);
  const out = new Uint8Array(width * toHeight * channels);
  for (let y = 0; y < toHeight; y++) {
    const { first, weights } = windows[y] as Window;
    for (let x = 0; x < width; x++)
      for (let channel = 0; channel < channels; channel++) {
        let sum = 0;
        for (let tap = 0; tap < weights.length; tap++)
          sum += (data[((first + tap) * width + x) * channels + channel] as number) * (weights[tap] as number);
        out[(y * width + x) * channels + channel] = toByte(sum);
      }
  }
  return out;
}

export type Pixels = { width: number; height: number; channels: number; data: Uint8Array };

export function resample(image: Pixels, toWidth: number, toHeight: number, kernel: Kernel): Pixels {
  const { width, height, channels } = image;
  const rows = (data: Uint8Array, rowCount: number) =>
    toWidth === width ? data : alongRows(data, width, rowCount, channels, toWidth, kernel);
  const columns = (data: Uint8Array, columnCount: number) =>
    toHeight === height ? data : alongColumns(data, columnCount, height, channels, toHeight, kernel);
  const shrinksHeightOnly = toHeight < height && toWidth > width;
  const data = shrinksHeightOnly
    ? rows(columns(image.data, width), toHeight)
    : columns(rows(image.data, height), toWidth);
  return { width: toWidth, height: toHeight, channels, data };
}
