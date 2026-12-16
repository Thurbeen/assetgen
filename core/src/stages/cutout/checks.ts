import Type, { type Static } from "typebox";
import type { Check } from "../../documents.ts";

export const ALPHA_CUTOFF = 128;

export type MatteMetrics = {
  alpha_coverage: number;
  stray_islands: number;
  largest_stray_island_pixels: number;
  subject_box: [left: number, top: number, right: number, bottom: number] | null;
};

const NEIGHBOURS = [
  [-1, -1],
  [0, -1],
  [1, -1],
  [-1, 0],
  [1, 0],
  [-1, 1],
  [0, 1],
  [1, 1],
] as const;

function islandSizes(alpha: Uint8Array, width: number, height: number): number[] {
  const seen = new Uint8Array(alpha.length);
  const pending = new Int32Array(alpha.length);
  const sizes: number[] = [];
  for (let start = 0; start < alpha.length; start++) {
    if (seen[start] || (alpha[start] as number) < ALPHA_CUTOFF) continue;
    let waiting = 0;
    let size = 0;
    pending[waiting++] = start;
    seen[start] = 1;
    while (waiting > 0) {
      const pixel = pending[--waiting] as number;
      size += 1;
      const x = pixel % width;
      const y = (pixel - x) / width;
      for (const [dx, dy] of NEIGHBOURS) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const neighbour = ny * width + nx;
        if (seen[neighbour] || (alpha[neighbour] as number) < ALPHA_CUTOFF) continue;
        seen[neighbour] = 1;
        pending[waiting++] = neighbour;
      }
    }
    sizes.push(size);
  }
  return sizes.sort((a, b) => b - a);
}

function subjectBox(alpha: Uint8Array, width: number, height: number): MatteMetrics["subject_box"] {
  let left = width;
  let top = height;
  let right = 0;
  let bottom = 0;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      if ((alpha[y * width + x] as number) < ALPHA_CUTOFF) continue;
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x + 1);
      bottom = Math.max(bottom, y + 1);
    }
  return right === 0 ? null : [left, top, right, bottom];
}

export function measureMatte(alpha: Uint8Array, width: number, height: number): MatteMetrics {
  const [subject = 0, ...stray] = islandSizes(alpha, width, height);
  const strayPixels = stray.reduce((sum, size) => sum + size, 0);
  return {
    alpha_coverage: (subject + strayPixels) / (width * height),
    stray_islands: stray.length,
    largest_stray_island_pixels: stray[0] ?? 0,
    subject_box: subjectBox(alpha, width, height),
  };
}

const RULES = {
  min_alpha_coverage: {
    bound: "min",
    measure: "alpha coverage",
    value: (metrics: MatteMetrics) => metrics.alpha_coverage,
  },
  max_alpha_coverage: {
    bound: "max",
    measure: "alpha coverage",
    value: (metrics: MatteMetrics) => metrics.alpha_coverage,
  },
  max_stray_islands: {
    bound: "max",
    measure: "stray islands",
    value: (metrics: MatteMetrics) => metrics.stray_islands,
  },
  max_stray_island_pixels: {
    bound: "max",
    measure: "largest stray island in pixels",
    value: (metrics: MatteMetrics) => metrics.largest_stray_island_pixels,
  },
} as const;

const Share = Type.Number({ minimum: 0, maximum: 1 });
const Count = Type.Integer({ minimum: 0 });

export const Thresholds = Type.Object(
  {
    min_alpha_coverage: Type.Optional(Share),
    max_alpha_coverage: Type.Optional(Share),
    max_stray_islands: Type.Optional(Count),
    max_stray_island_pixels: Type.Optional(Count),
  },
  { additionalProperties: false },
);

export type Thresholds = Static<typeof Thresholds>;

export function judgeMatte(image: string, metrics: MatteMetrics, thresholds: Thresholds): Check[] {
  const checks: Check[] = [];
  for (const [name, rule] of Object.entries(RULES) as [keyof typeof RULES, (typeof RULES)[keyof typeof RULES]][]) {
    const limit = thresholds[name];
    if (limit === undefined) continue;
    const value = rule.value(metrics);
    const passed = rule.bound === "max" ? value <= limit : value >= limit;
    const outcome = passed ? "is within" : rule.bound === "max" ? "exceeds" : "is under";
    checks.push({
      name: `${image} ${name}`,
      passed,
      value,
      limit,
      message: `${image}: ${rule.measure} ${value} ${outcome} ${name} ${limit}`,
    });
  }
  return checks;
}
