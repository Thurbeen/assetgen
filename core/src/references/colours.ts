import sharp from "sharp";

const SAMPLE_SIDE = 48;
const PALETTE_SIZE = 6;
const LEAST_DISTANCE = 60;
const CHANNEL_STEP = 32;
const SAME_COLOUR = 24;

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

function insideOneColour({ pixels, width, height }: Raster): Colour[] {
  return pixels.filter((pixel, at) => {
    const [x, y] = [at % width, Math.floor(at / width)];
    if (x === 0 || y === 0 || x === width - 1 || y === height - 1) return false;
    return [at - 1, at + 1, at - width, at + width].every(
      (beside) => distance(pixels[beside] as Colour, pixel) <= SAME_COLOUR,
    );
  });
}

const borderOf = ({ pixels, width, height }: Raster): Colour[] =>
  pixels.filter((_, at) => at < width || at >= width * (height - 1) || at % width === 0 || at % width === width - 1);

export async function subjectColours(path: string): Promise<NamedColour[]> {
  const raster = await rasterOf(path);
  const [background] = mostUsed(borderOf(raster));
  const apart = (pixels: Colour[]) =>
    pixels.filter((pixel) => background && distance(pixel, background) >= LEAST_DISTANCE);
  const candidates = [apart(insideOneColour(raster)), apart(raster.pixels), raster.pixels];
  return named(mostUsed(candidates.find(({ length }) => length > 0) ?? []));
}
