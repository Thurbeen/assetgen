import { LANCZOS, type Pixels, resized } from "./pixels.ts";

export const SUPERSAMPLE = 4;

const INSIDE = 255;

type Point = readonly [number, number];

function drawn(width: number, height: number, inside: (x: number, y: number) => boolean): Pixels {
  const data = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (inside(x, y)) data[y * width + x] = INSIDE;
  return { width, height, channels: 1, data };
}

const smoothed = (big: Pixels): Pixels => resized(big, big.width / SUPERSAMPLE, big.height / SUPERSAMPLE, LANCZOS);

const ROW_CENTRE = 0.5;

function spanAcross(corners: Point[], y: number): [number, number] | undefined {
  const crossings: number[] = [];
  for (let index = 0; index < corners.length; index++) {
    const [ax, ay] = corners[index] as Point;
    const [bx, by] = corners[(index + 1) % corners.length] as Point;
    if (Math.min(ay, by) > y || Math.max(ay, by) < y) continue;
    if (ay === by) crossings.push(ax, bx);
    else crossings.push(ax + ((y - ay) / (by - ay)) * (bx - ax));
  }
  return crossings.length === 0 ? undefined : [Math.floor(Math.min(...crossings)), Math.floor(Math.max(...crossings))];
}

export const convexPolygonMask = (width: number, height: number, corners: (scale: number) => Point[]): Pixels => {
  const scaled = corners(SUPERSAMPLE);
  const spans = Array.from({ length: height * SUPERSAMPLE }, (_, y) => spanAcross(scaled, y + ROW_CENTRE));
  return smoothed(
    drawn(
      width * SUPERSAMPLE,
      height * SUPERSAMPLE,
      (x, y) => spans[y] !== undefined && x >= spans[y][0] && x <= spans[y][1],
    ),
  );
};

export function ellipseMask(width: number, height: number, box: readonly [number, number, number, number]): Pixels {
  const [left, top, right, bottom] = box.map((edge) => Math.trunc(edge * SUPERSAMPLE)) as [
    number,
    number,
    number,
    number,
  ];
  const [centreX, centreY] = [(left + right) / 2, (top + bottom) / 2];
  const [radiusX, radiusY] = [(right - left + 1) / 2, (bottom - top + 1) / 2];
  return smoothed(
    drawn(
      width * SUPERSAMPLE,
      height * SUPERSAMPLE,
      (x, y) => ((x - centreX) / radiusX) ** 2 + ((y - centreY) / radiusY) ** 2 <= 1,
    ),
  );
}
