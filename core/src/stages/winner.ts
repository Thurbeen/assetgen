import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { encode } from "fast-png";
import Type from "typebox";
import { parse } from "../contract.ts";
import type { JobResult } from "../documents.ts";
import { readPng } from "../mesh/image.ts";
import { loadModel, type Model } from "../mesh/model.ts";
import { checkSilhouette, DEFAULT_ALPHA_CUTOFF } from "../mesh/silhouette.ts";
import { JobFailure, type JobRun } from "../runner/transport.ts";
import type { TryScore, TryScores } from "../shape-tries.ts";

const Params = Type.Object(
  {
    size: Type.Optional(Type.Integer({ minimum: 16, maximum: 1024 })),
    redo_comments: Type.Optional(Type.Array(Type.String())),
  },
  { additionalProperties: false },
);

const DEFAULT_SIZE = 128;
const FILL = 0.9;
const TRY_INPUT = /^shape\/try-(\d+)\.glb$/;
const CUTOUT_INPUT = /^cutout\/seed-\d+(?:-(back|left|right|top))?\.cutout\.png$/;

type Plane = (x: number, y: number, z: number) => [number, number];

const PLANES: Record<string, Plane> = {
  front: (x, y) => [x, y],
  back: (x, y) => [-x, y],
  left: (_x, y, z) => [-z, y],
  right: (_x, y, z) => [z, y],
  top: (x, _y, z) => [x, -z],
};

type Mask = Uint8Array;
type Box = { minX: number; minY: number; width: number; height: number };

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function fit(box: Box, size: number) {
  const scale = (size * FILL) / Math.max(box.width, box.height, Number.EPSILON);
  return {
    scale,
    offsetX: (size - box.width * scale) / 2,
    offsetY: (size - box.height * scale) / 2,
  };
}

function meshMask(model: Model, plane: Plane, size: number): Mask {
  const projected = model.primitives.map(({ positions }) => {
    const points = new Float64Array((positions.length / 3) * 2);
    for (let vertex = 0; vertex * 3 < positions.length; vertex++) {
      const [u, v] = plane(positions[vertex * 3] ?? 0, positions[vertex * 3 + 1] ?? 0, positions[vertex * 3 + 2] ?? 0);
      points[vertex * 2] = u;
      points[vertex * 2 + 1] = -v;
    }
    return points;
  });
  let [minX, minY, maxX, maxY] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const points of projected)
    for (let at = 0; at < points.length; at += 2) {
      const [u, v] = [points[at] ?? 0, points[at + 1] ?? 0];
      [minX, minY, maxX, maxY] = [Math.min(minX, u), Math.min(minY, v), Math.max(maxX, u), Math.max(maxY, v)];
    }
  const mask = new Uint8Array(size * size);
  if (maxX < minX) return mask;
  const box = { minX, minY, width: maxX - minX, height: maxY - minY };
  const { scale, offsetX, offsetY } = fit(box, size);
  model.primitives.forEach(({ triangles }, primitive) => {
    const points = projected[primitive] as Float64Array;
    const at = (corner: number): [number, number] => [
      ((points[corner * 2] ?? 0) - box.minX) * scale + offsetX,
      ((points[corner * 2 + 1] ?? 0) - box.minY) * scale + offsetY,
    ];
    for (let first = 0; first < triangles.length; first += 3)
      fillTriangle(mask, size, at(triangles[first] ?? 0), at(triangles[first + 1] ?? 0), at(triangles[first + 2] ?? 0));
  });
  return mask;
}

function fillTriangle(mask: Mask, size: number, a: [number, number], b: [number, number], c: [number, number]) {
  const area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  if (area === 0) return;
  const left = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0])));
  const right = Math.min(size - 1, Math.ceil(Math.max(a[0], b[0], c[0])));
  const top = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1])));
  const bottom = Math.min(size - 1, Math.ceil(Math.max(a[1], b[1], c[1])));
  const side = (p: [number, number], q: [number, number], x: number, y: number) =>
    ((q[0] - p[0]) * (y - p[1]) - (q[1] - p[1]) * (x - p[0])) * Math.sign(area);
  for (let y = top; y <= bottom; y++)
    for (let x = left; x <= right; x++) {
      const [cx, cy] = [x + 0.5, y + 0.5];
      if (side(a, b, cx, cy) >= 0 && side(b, c, cx, cy) >= 0 && side(c, a, cx, cy) >= 0) mask[y * size + x] = 1;
    }
}

function cutoutMask(file: string, size: number): Mask {
  const image = readPng(file);
  const inside = (x: number, y: number) => (image.rgba[(y * image.width + x) * 4 + 3] ?? 0) >= DEFAULT_ALPHA_CUTOFF;
  let [minX, minY, maxX, maxY] = [image.width, image.height, -1, -1];
  for (let y = 0; y < image.height; y++)
    for (let x = 0; x < image.width; x++)
      if (inside(x, y))
        [minX, minY, maxX, maxY] = [Math.min(minX, x), Math.min(minY, y), Math.max(maxX, x), Math.max(maxY, y)];
  const mask = new Uint8Array(size * size);
  if (maxX < 0) return mask;
  const box = { minX, minY, width: maxX + 1 - minX, height: maxY + 1 - minY };
  const { scale, offsetX, offsetY } = fit(box, size);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const sourceX = Math.floor(minX + (x + 0.5 - offsetX) / scale);
      const sourceY = Math.floor(minY + (y + 0.5 - offsetY) / scale);
      if (sourceX >= minX && sourceX <= maxX && sourceY >= minY && sourceY <= maxY && inside(sourceX, sourceY))
        mask[y * size + x] = 1;
    }
  return mask;
}

function maskPng(mask: Mask, size: number): Uint8Array {
  const data = new Uint8Array(size * size * 4);
  mask.forEach((filled, pixel) => {
    if (filled) data.set([255, 255, 255, 255], pixel * 4);
  });
  return encode({ width: size, height: size, data, channels: 4, depth: 8 });
}

function inputsMatching(run: JobRun, pattern: RegExp) {
  return Object.entries(run.job.inputs).flatMap(([name, input]) => {
    const match = pattern.exec(name);
    return match ? [{ name, match, path: join(run.dir, input.path) }] : [];
  });
}

export async function winner(run: JobRun): Promise<JobResult> {
  const params = parse(Params, run.job.params, "the winner params");
  const size = params.size ?? DEFAULT_SIZE;
  const tries = inputsMatching(run, TRY_INPUT)
    .map(({ name, match, path }) => ({ number: Number(match[1]), name, path }))
    .sort((a, b) => a.number - b.number);
  if (tries.length === 0) throw new JobFailure("the winner stage was given no shape try: it needs shape/try-<n>.glb");
  const views = inputsMatching(run, CUTOUT_INPUT).map(({ match, path }) => ({ side: match[1] ?? "front", path }));
  if (views.length === 0)
    throw new JobFailure("the winner stage was given no approved view: it needs the kept seed's cutout/*.cutout.png");
  const twice = views.find((view, index) => views.findIndex((other) => other.side === view.side) !== index);
  if (twice) throw new JobFailure(`two approved views show the ${twice.side} side: keep one seed's cutouts`);

  const outputs: Record<string, string> = {};
  const write = (file: string, bytes: Uint8Array) => {
    const path = join(run.dir, run.job.output_dir, file);
    writeFileSync(path, bytes);
    outputs[file] = sha256(bytes);
    return path;
  };
  const viewFiles = new Map(
    views.map(({ side, path }) => [side, write(`view-${side}.png`, maskPng(cutoutMask(path, size), size))]),
  );
  const scores: TryScore[] = [];
  for (const entry of tries) {
    const model = await loadModel(entry.path);
    const perView: Record<string, number> = {};
    for (const { side } of views) {
      const render = write(
        `try-${entry.number}-${side}.png`,
        maskPng(meshMask(model, PLANES[side] as Plane, size), size),
      );
      perView[side] = (await checkSilhouette(render, viewFiles.get(side) as string)).metrics.iou;
    }
    const values = Object.values(perView);
    scores.push({
      try: entry.number,
      mesh: basename(entry.name),
      score: values.reduce((sum, value) => sum + value, 0) / values.length,
      views: perView,
    });
  }
  const best = scores.reduce((top, entry) => (entry.score > top.score ? entry : top));
  const report: TryScores = { automatic: best.try, tries: scores };
  write("scores.json", new TextEncoder().encode(`${JSON.stringify(report, null, 2)}\n`));
  return {
    version: 2,
    job_key: run.job.job_key,
    status: "ok",
    outputs,
    metrics: { automatic: best.try, scores: Object.fromEntries(scores.map((entry) => [entry.try, entry.score])) },
    model_revision: null,
    tool_versions: {},
  };
}
