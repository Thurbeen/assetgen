import { type Colour, composite, filled, type Pixels } from "../../image/pixels.ts";
import { convexPolygonMask } from "../../image/shapes.ts";

export type Hexagon = { radius_share: number; background: Colour };

const FIRST_CORNER_DEGREES = 30;
const CORNERS = 6;

export function pointyHexagon(size: number, radiusShare: number, scale = 1): [number, number][] {
  const centre = (size * scale) / 2;
  const radius = size * scale * radiusShare;
  return Array.from({ length: CORNERS }, (_, corner) => {
    const angle = ((FIRST_CORNER_DEGREES + corner * (360 / CORNERS)) * Math.PI) / 180;
    return [centre + radius * Math.cos(angle), centre + radius * Math.sin(angle)];
  });
}

export const hexMask = (size: number, radiusShare: number): Pixels =>
  convexPolygonMask(size, size, (scale) => pointyHexagon(size, radiusShare, scale));

export const hexMasked = (image: Pixels, hexagon: Hexagon): Pixels =>
  composite(image, filled(image.width, image.height, hexagon.background), hexMask(image.width, hexagon.radius_share));
