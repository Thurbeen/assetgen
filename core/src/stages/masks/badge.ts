import {
  type Colour,
  composite,
  cropped,
  filled,
  LANCZOS,
  luminance,
  pasted,
  pixelAt,
  type Pixels,
  resized,
  roundHalfToEven,
} from "../../image/pixels.ts";
import { ellipseMask } from "../../image/shapes.ts";

const CLOSE_ENOUGH = 25;
const EDGE_DIFFERENCE = 30;
const CORNER_INSET = 3;
const MASK_MARGIN = 2;

export type Circle = { x: number; y: number; radius: number };

export function cornerColour(image: Pixels): Colour {
  const [right, bottom] = [image.width - 1 - CORNER_INSET, image.height - 1 - CORNER_INSET];
  const corners = [
    pixelAt(image, CORNER_INSET, CORNER_INSET),
    pixelAt(image, right, CORNER_INSET),
    pixelAt(image, CORNER_INSET, bottom),
    pixelAt(image, right, bottom),
  ];
  const secondLowest = (channel: number) =>
    corners.map((corner) => corner[channel] as number).sort((a, b) => a - b)[1] as number;
  return [secondLowest(0), secondLowest(1), secondLowest(2)];
}

export const closeTo = (colour: Colour, background: Colour): boolean =>
  Math.max(...colour.map((value, channel) => Math.abs(value - (background[channel] as number)))) <= CLOSE_ENOUGH;

export function badgeCircle(image: Pixels, background: Colour): Circle | undefined {
  let [left, top, right] = [image.width, image.height, -1];
  for (let y = 0; y < image.height; y++)
    for (let x = 0; x < image.width; x++) {
      const [red, green, blue] = pixelAt(image, x, y);
      if (
        luminance([Math.abs(red - background[0]), Math.abs(green - background[1]), Math.abs(blue - background[2])]) <=
        EDGE_DIFFERENCE
      )
        continue;
      left = Math.min(left, x);
      right = Math.max(right, x + 1);
      top = Math.min(top, y);
    }
  if (right < 0) return undefined;
  const radius = (right - left) / 2;
  return { x: (left + right) / 2, y: top + radius, radius };
}

const onBackground = (image: Pixels, background: Colour, box: readonly [number, number, number, number]): Pixels =>
  composite(image, filled(image.width, image.height, background), ellipseMask(image.width, image.height, box));

export type Masked = { image: Pixels; circle: Circle } | { unchanged: string };

export function badgeMasked(image: Pixels, setBackground: Colour): Masked {
  const background = cornerColour(image);
  if (closeTo(background, setBackground)) return { unchanged: "the corners already have the set background" };
  const circle = badgeCircle(image, background);
  if (!circle) return { unchanged: "nothing differs from the background" };
  const reach = circle.radius + MASK_MARGIN;
  return {
    image: onBackground(image, setBackground, [circle.x - reach, circle.y - reach, circle.x + reach, circle.y + reach]),
    circle,
  };
}

const NO_RIM_RADIUS_SHARE = 0.2;

export type RimColour = { red_over_blue: number; darkest: number; lightest: number };
export type BadgeSet = { background: Colour; radius_share: number; small_radius_share: number; rim: RimColour };
const MIN_RIM_PIXELS = 3;
const OUTLIER_ROUNDS = 3;
const OUTLIER_PIXELS = 6;
const ANGLE_BINS = 16;
const MIN_COVERED_BINS = 8;

type Point = readonly [number, number];

export const isRim = ([red, green, blue]: Colour, rim: RimColour): boolean =>
  red - blue > rim.red_over_blue && rim.darkest < (red + green + blue) / 3 && (red + green + blue) / 3 < rim.lightest;

export function edgePoints(image: Pixels, rim: RimColour): Point[] {
  const { width, height } = image;
  const onRim = (x: number, y: number) => isRim(pixelAt(image, x, y), rim);
  const points: Point[] = [];
  for (let y = 0; y < height; y++) {
    const xs = Array.from({ length: width }, (_, x) => x).filter((x) => onRim(x, y));
    if (xs.length >= MIN_RIM_PIXELS) points.push([xs[0] as number, y], [xs.at(-1) as number, y]);
  }
  for (let x = 0; x < width; x++) {
    const ys = Array.from({ length: height }, (_, y) => y).filter((y) => onRim(x, y));
    if (ys.length >= MIN_RIM_PIXELS) points.push([x, ys[0] as number], [x, ys.at(-1) as number]);
  }
  return points;
}

type Row = [number, number, number];
type Matrix = [Row, Row, Row];

const determinant = ([[a, b, c], [d, e, f], [g, h, i]]: Matrix) =>
  a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);

const withColumn = (matrix: Matrix, column: 0 | 1 | 2, values: Row): Matrix =>
  matrix.map((row, index) => {
    const replaced: Row = [...row];
    replaced[column] = values[index as 0 | 1 | 2];
    return replaced;
  }) as Matrix;

export function fitCircle(points: Point[]): Circle {
  const sum = (of: (point: Point) => number) => points.reduce((total, point) => total + of(point), 0);
  const squared = ([x, y]: Point) => x * x + y * y;
  const normal: Matrix = [
    [sum(([x]) => x * x), sum(([x, y]) => x * y), sum(([x]) => x)],
    [sum(([x, y]) => x * y), sum(([, y]) => y * y), sum(([, y]) => y)],
    [sum(([x]) => x), sum(([, y]) => y), points.length],
  ];
  const sums: Row = [
    sum((point) => squared(point) * point[0]),
    sum((point) => squared(point) * point[1]),
    sum(squared),
  ];
  const whole = determinant(normal);
  const [a, b, c] = ([0, 1, 2] as const).map((column) => determinant(withColumn(normal, column, sums)) / whole) as Row;
  const [x, y] = [a / 2, b / 2];
  return { x, y, radius: Math.sqrt(c + x * x + y * y) };
}

function surrounds(points: Point[], centre: Circle): boolean {
  const bins = new Set(
    points.map(
      ([x, y]) =>
        Math.trunc(((Math.atan2(y - centre.y, x - centre.x) + Math.PI) / (2 * Math.PI)) * ANGLE_BINS) % ANGLE_BINS,
    ),
  );
  return bins.size >= MIN_COVERED_BINS;
}

export function rimCircle(image: Pixels, rimColour: RimColour): Circle | undefined {
  let points = edgePoints(image, rimColour);
  for (let round = 0; round < OUTLIER_ROUNDS; round++) {
    const circle = fitCircle(points);
    points = points.filter(
      ([x, y]) => Math.abs(Math.hypot(x - circle.x, y - circle.y) - circle.radius) <= OUTLIER_PIXELS,
    );
  }
  const circle = fitCircle(points);
  const fitted = [circle.x, circle.y, circle.radius].every(Number.isFinite);
  return fitted && surrounds(points, circle) ? circle : undefined;
}

export function scaledToTheSetRadius(image: Pixels, rim: Circle, set: BadgeSet): Pixels {
  const target = image.width * set.radius_share;
  const side = roundHalfToEven(2 * target);
  const badge = resized(
    cropped(
      image,
      roundHalfToEven(rim.x - rim.radius),
      roundHalfToEven(rim.y - rim.radius),
      roundHalfToEven(rim.x + rim.radius),
      roundHalfToEven(rim.y + rim.radius),
    ),
    side,
    side,
    LANCZOS,
  );
  const centre = image.width / 2;
  const corner = roundHalfToEven(centre - target);
  const canvas = pasted(filled(image.width, image.height, set.background), badge, corner, corner);
  return onBackground(canvas, set.background, [centre - target, centre - target, centre + target, centre + target]);
}

export type Scaled = { image: Pixels; rim: Circle } | { unchanged: string };

export function badgeScaled(image: Pixels, set: BadgeSet): Scaled {
  const rim = rimCircle(image, set.rim);
  if (!rim) return { unchanged: "no rim of the set colour surrounds the badge" };
  if (!(NO_RIM_RADIUS_SHARE * image.width < rim.radius && rim.radius < set.small_radius_share * image.width))
    return { unchanged: `the rim radius ${rim.radius.toFixed(1)} is not small for a ${image.width} pixel image` };
  return { image: scaledToTheSetRadius(image, rim, set), rim };
}
