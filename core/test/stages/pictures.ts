import { type Colour, filled, type Pixels, RGB } from "../../src/image/pixels.ts";

function painted(image: Pixels, colour: Colour, covers: (x: number, y: number) => boolean): Pixels {
  const data = Uint8Array.from(image.data);
  for (let y = 0; y < image.height; y++)
    for (let x = 0; x < image.width; x++) if (covers(x, y)) data.set(colour, (y * image.width + x) * RGB);
  return { ...image, data };
}

const box = (image: Pixels, colour: Colour, left: number, top: number, right: number, bottom: number) =>
  painted(image, colour, (x, y) => x >= left && x <= right && y >= top && y <= bottom);

const disc = (image: Pixels, colour: Colour, centreX: number, centreY: number, radius: number) =>
  painted(image, colour, (x, y) => Math.hypot(x - centreX, y - centreY) <= radius);

export const TILE_GREEN: Colour = [40, 90, 60];
export const TILE_SIZE = 64;

export const tile = (width = TILE_SIZE, height = TILE_SIZE): Pixels => filled(width, height, TILE_GREEN);

export const BADGE_SIZE = 96;
export const BADGE_CENTRE = { x: 50, y: 44 };
export const BADGE_BLUE: Colour = [40, 40, 90];
const RIM_BROWN: Colour = [150, 100, 50];
const RIM_WIDTH = 6;

export const badge = (background: Colour, radius: number): Pixels =>
  disc(
    disc(filled(BADGE_SIZE, BADGE_SIZE, background), RIM_BROWN, BADGE_CENTRE.x, BADGE_CENTRE.y, radius),
    BADGE_BLUE,
    BADGE_CENTRE.x,
    BADGE_CENTRE.y,
    radius - RIM_WIDTH,
  );

const STUDIO_GREY: Colour = [210, 210, 210];
const BODY: Colour = [60, 30, 30];

export function figure(facing: "left" | "right" | "front"): Pixels {
  const body = box(filled(192, 256, STUDIO_GREY), BODY, 72, 64, 120, 192);
  if (facing === "left") return box(body, BODY, 24, 96, 72, 128);
  if (facing === "right") return box(body, BODY, 120, 96, 168, 128);
  return body;
}

export function pattern(): Pixels {
  const [width, height] = [192, 256];
  const data = new Uint8Array(width * height * RGB);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      data.set([(x * 3 + y * 5) % 256, (x * x + y) % 256, (x + y * y) % 256], (y * width + x) * RGB);
  return { width, height, channels: RGB, data };
}

export const PICTURES: Record<string, () => Pixels> = {
  tile,
  "wide-tile": () => tile(TILE_SIZE, TILE_SIZE / 2),
  "badge-on-green": () => badge([120, 180, 120], 30),
  "badge-on-set-grey": () => badge([190, 190, 190], 30),
  "large-badge-on-set-grey": () => badge([190, 190, 190], 44),
};
