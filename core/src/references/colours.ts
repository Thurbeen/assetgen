import sharp from "sharp";

const SAMPLE_SIDE = 48;
const PALETTE_SIZE = 6;
const LEAST_DISTANCE = 60;
const CHANNEL_STEP = 32;
const SAME_COLOUR = 24;
const SUBJECT_SIDE = 256;
const PLAIN_BORDER = 0.9;
const LEAST_FIGURE = 0.05;

type Colour = [red: number, green: number, blue: number];

const NAMED: Record<string, Colour> = {
  black: [20, 20, 20],
  grey: [128, 128, 128],
  white: [245, 245, 245],
  red: [200, 40, 40],
  orange: [230, 120, 40],
  brown: [120, 75, 40],
  cream: [250, 235, 205],
  yellow: [235, 205, 60],
  green: [70, 150, 70],
  "lime green": [155, 210, 60],
  teal: [25, 130, 125],
  blue: [50, 90, 200],
  purple: [120, 60, 160],
  pink: [235, 130, 170],
};

const distance = (a: Colour, b: Colour) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

const nameOf = (colour: Colour) =>
  Object.entries(NAMED).reduce((best, named) =>
    distance(named[1], colour) < distance(best[1], colour) ? named : best,
  )[0];

const hexOf = (colour: Colour) => `#${colour.map((value) => value.toString(16).padStart(2, "0")).join("")}`;

type Bucket = { pixels: number; sum: Colour };

type Raster = { pixels: Colour[]; width: number; height: number };

async function rasterOf(path: string, side?: number): Promise<Raster> {
  const { data, info } = await sharp(path)
    .resize(side === undefined ? {} : { width: side, height: side, fit: "inside", kernel: "nearest" })
    .removeAlpha()
    .toColourspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });
  const pixels = Array.from({ length: data.length / 3 }, (_, at) => [...data.subarray(at * 3, at * 3 + 3)] as Colour);
  return { pixels, width: info.width, height: info.height };
}

export type NamedColour = { name: string; hex: string };

function mostUsed(pixels: Colour[]): Colour[] {
  const buckets = new Map<string, Bucket>();
  for (const pixel of pixels) {
    const key = pixel.map((value) => Math.floor(value / CHANNEL_STEP)).join();
    const { pixels: count, sum } = buckets.get(key) ?? { pixels: 0, sum: [0, 0, 0] };
    buckets.set(key, {
      pixels: count + 1,
      sum: [sum[0] + pixel[0], sum[1] + pixel[1], sum[2] + pixel[2]],
    });
  }
  const chosen: Colour[] = [];
  for (const { pixels: count, sum } of [...buckets.values()].sort((a, b) => b.pixels - a.pixels)) {
    const colour = sum.map((value) => Math.round(value / count)) as Colour;
    if (chosen.every((other) => distance(other, colour) >= LEAST_DISTANCE)) chosen.push(colour);
    if (chosen.length === PALETTE_SIZE) break;
  }
  return chosen;
}

const named = (colours: Colour[]): NamedColour[] =>
  colours.map((colour) => ({ name: nameOf(colour), hex: hexOf(colour) }));

export async function mainColours(paths: string[]): Promise<NamedColour[]> {
  const samples = await Promise.all(paths.map((path) => rasterOf(path, SAMPLE_SIDE)));
  return named(mostUsed(samples.flatMap(({ pixels }) => pixels)));
}

function neighboursOf({ width, height }: Raster, at: number): number[] {
  const [x, y] = [at % width, Math.floor(at / width)];
  return [
    ...(x > 0 ? [at - 1] : []),
    ...(x < width - 1 ? [at + 1] : []),
    ...(y > 0 ? [at - width] : []),
    ...(y < height - 1 ? [at + width] : []),
  ];
}

const isLike = (a: Colour | undefined, b: Colour | undefined) =>
  a !== undefined && b !== undefined && distance(a, b) <= SAME_COLOUR;

const borderOf = (raster: Raster): number[] =>
  [...raster.pixels.keys()].filter((at) => neighboursOf(raster, at).length < 4);

function plainBackground(raster: Raster): Set<number> | undefined {
  const { pixels } = raster;
  const border = borderOf(raster);
  const [colour] = mostUsed(border.map((at) => pixels[at] as Colour));
  const reached = new Set(border.filter((at) => isLike(pixels[at], colour)));
  if (reached.size < border.length * PLAIN_BORDER) return undefined;
  for (const at of reached)
    for (const beside of neighboursOf(raster, at)) if (isLike(pixels[beside], colour)) reached.add(beside);
  return reached;
}

export async function subjectColours(path: string): Promise<NamedColour[]> {
  const raster = await rasterOf(path, SUBJECT_SIDE);
  const { pixels } = raster;
  const background = plainBackground(raster);
  if (!background || pixels.length - background.size < pixels.length * LEAST_FIGURE) return [];
  const isInsideOneColour = (at: number) =>
    neighboursOf(raster, at).every((beside) => isLike(pixels[beside], pixels[at]));
  return named(mostUsed(pixels.filter((_, at) => !background.has(at) && isInsideOneColour(at))));
}
