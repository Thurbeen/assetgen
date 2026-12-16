import { readFileSync } from "node:fs";
import type { Image } from "./image.ts";

export type Lab = readonly [number, number, number];

export type Palette = { colours: string[]; lab: Lab[] };

export class PaletteError extends Error {}

const HEX_COLOUR = /^#[0-9a-f]{6}$/i;

function linear(channel: number): number {
  const value = channel / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

export function oklab(red: number, green: number, blue: number): Lab {
  const [r, g, b] = [linear(red), linear(green), linear(blue)];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

export function paletteOf(colours: string[]): Palette {
  return {
    colours,
    lab: colours.map((colour) =>
      oklab(
        Number.parseInt(colour.slice(1, 3), 16),
        Number.parseInt(colour.slice(3, 5), 16),
        Number.parseInt(colour.slice(5, 7), 16),
      ),
    ),
  };
}

export function readPalette(file: string): Palette {
  let colours: unknown;
  try {
    colours = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new PaletteError(`${file} cannot be read as a palette: ${(error as Error).message}`);
  }
  if (
    !Array.isArray(colours) ||
    colours.length === 0 ||
    !colours.every((colour): colour is string => typeof colour === "string" && HEX_COLOUR.test(colour))
  ) {
    throw new PaletteError(`${file} is not a palette: it must be a JSON list of #rrggbb colours, with at least one`);
  }
  return paletteOf(colours);
}

export type Nearest = { index: number; distance: number };

export function nearestColour(palette: Palette, colour: Lab): Nearest {
  let nearest: Nearest = { index: -1, distance: Infinity };
  palette.lab.forEach((candidate, index) => {
    const distance = Math.hypot(candidate[0] - colour[0], candidate[1] - colour[1], candidate[2] - colour[2]);
    if (distance < nearest.distance) nearest = { index, distance };
  });
  return nearest;
}

export type ColourCount = { nearest: Nearest; pixels: number };

export function coloursOnPalette(image: Image, palette: Palette, isCounted: (alpha: number) => boolean): ColourCount[] {
  const pixelsOfColour = new Map<number, number>();
  for (let offset = 0; offset < image.rgba.length; offset += 4) {
    if (!isCounted(image.rgba[offset + 3] ?? 0)) continue;
    const colour =
      ((image.rgba[offset] ?? 0) << 16) | ((image.rgba[offset + 1] ?? 0) << 8) | (image.rgba[offset + 2] ?? 0);
    pixelsOfColour.set(colour, (pixelsOfColour.get(colour) ?? 0) + 1);
  }
  return [...pixelsOfColour].map(([colour, pixels]) => ({
    nearest: nearestColour(palette, oklab(colour >> 16, (colour >> 8) & 255, colour & 255)),
    pixels,
  }));
}
