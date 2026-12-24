import { GENERIC_PROJECT } from "../project/generic.ts";
import sharp from "sharp";
import type { ProjectConfig } from "../project/schema.ts";
import { type DirectionRules, LIMITS, type Reference } from "../schema/references.ts";
import { inForce, readDirections, tokensOver } from "./direction.ts";
import { readLibrary, referencePath } from "./library.ts";

const SAMPLE_SIDE = 48;
const PALETTE_SIZE = 6;
const FEWEST_COLOURS = 3;
const LEAST_DISTANCE = 60;
const CHANNEL_STEP = 32;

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

async function pixelsOf(path: string): Promise<Colour[]> {
  const raw = await sharp(path)
    .resize(SAMPLE_SIDE, SAMPLE_SIDE, { fit: "inside", kernel: "nearest" })
    .removeAlpha()
    .raw()
    .toBuffer();
  return Array.from({ length: raw.length / 3 }, (_, at) => [...raw.subarray(at * 3, at * 3 + 3)] as Colour);
}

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

const lendsPalette = ({ pinned, takes }: Reference) => pinned && takes.includes("palette");

const wholeWords = (text: string, most: number) =>
  text.length <= most ? text : text.slice(0, text.lastIndexOf(" ", most)).slice(0, most);

function shortEnough(rules: DirectionRules, fewestColours: number): DirectionRules {
  if (tokensOver(rules) <= 0) return rules;
  const { style, palette } = rules;
  if (palette.length > fewestColours) return shortEnough({ ...rules, palette: palette.slice(0, -1) }, fewestColours);
  const shorter = wholeWords(style, style.length - 1);
  return shorter ? shortEnough({ ...rules, style: shorter }, fewestColours) : rules;
}

export async function draftDirection(store: string, project: ProjectConfig): Promise<DirectionRules> {
  const stills = readLibrary(store)
    .filter(lendsPalette)
    .flatMap(({ picture }) => picture?.stills.slice(0, 1) ?? []);
  const pixels = await Promise.all(stills.map(({ file }) => pixelsOf(referencePath(store, file))));
  const current = inForce(readDirections(store))?.rules;
  const sampled = mostUsed(pixels.flat()).map((colour) => ({ name: nameOf(colour), hex: hexOf(colour) }));
  const draft = {
    style: wholeWords((current?.style ?? project.style.concept).trim() || GENERIC_PROJECT.style.concept, LIMITS.style),
    palette: sampled.length ? sampled : (current?.palette ?? []),
    do: current?.do ?? [],
    dont: current?.dont ?? [],
  };
  return shortEnough(draft, current ? 0 : FEWEST_COLOURS);
}
