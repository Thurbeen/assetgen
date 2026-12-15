import type { Model } from "./model.ts";

export type Welded = {
  positions: Float64Array;
  triangles: Uint32Array;
};

export type EdgeCounts = {
  nonManifoldEdges: number;
  boundaryEdges: number;
  inconsistentEdges: number;
  degenerateTriangles: number;
  parts: number;
};

export type Bounds = { min: [number, number, number]; max: [number, number, number]; diagonal: number };

export type Symmetry = { maxError: number; meanError: number };

function weldKey(x: number, y: number, z: number, tolerance: number): string {
  if (tolerance > 0) return `${Math.round(x / tolerance)},${Math.round(y / tolerance)},${Math.round(z / tolerance)}`;
  return `${x + 0},${y + 0},${z + 0}`;
}

export function weld(model: Model, tolerance: number): Welded {
  const ids = new Map<string, number>();
  const positions: number[] = [];
  const triangles: number[] = [];
  for (const primitive of model.primitives) {
    const weldedId = new Uint32Array(primitive.positions.length / 3);
    for (let vertex = 0; vertex < weldedId.length; vertex++) {
      const x = primitive.positions[vertex * 3] ?? 0;
      const y = primitive.positions[vertex * 3 + 1] ?? 0;
      const z = primitive.positions[vertex * 3 + 2] ?? 0;
      const key = weldKey(x, y, z, tolerance);
      let id = ids.get(key);
      if (id === undefined) {
        id = ids.size;
        ids.set(key, id);
        positions.push(x, y, z);
      }
      weldedId[vertex] = id;
    }
    for (const corner of primitive.triangles) triangles.push(weldedId[corner] ?? 0);
  }
  return { positions: Float64Array.from(positions), triangles: Uint32Array.from(triangles) };
}

function hasNoArea(positions: Float64Array, a: number, b: number, c: number, degenerateRatio: number): boolean {
  const at = (vertex: number, axis: number) => positions[vertex * 3 + axis] ?? 0;
  const ab = [at(b, 0) - at(a, 0), at(b, 1) - at(a, 1), at(b, 2) - at(a, 2)] as const;
  const ac = [at(c, 0) - at(a, 0), at(c, 1) - at(a, 1), at(c, 2) - at(a, 2)] as const;
  const bc = [ac[0] - ab[0], ac[1] - ab[1], ac[2] - ab[2]] as const;
  const cross = [ab[1] * ac[2] - ab[2] * ac[1], ab[2] * ac[0] - ab[0] * ac[2], ab[0] * ac[1] - ab[1] * ac[0]] as const;
  const doubleArea = Math.hypot(...cross);
  const longestSquared = Math.max(ab[0] ** 2 + ab[1] ** 2 + ab[2] ** 2, ac[0] ** 2 + ac[1] ** 2 + ac[2] ** 2, bc[0] ** 2 + bc[1] ** 2 + bc[2] ** 2);
  return doubleArea <= degenerateRatio * longestSquared;
}

const BACKWARD_USE = 1 << 16;
const FORWARD_USES = BACKWARD_USE - 1;

function findRoot(parent: Uint32Array, vertex: number): number {
  let root = vertex;
  while ((parent[root] ?? root) !== root) root = parent[root] ?? root;
  while ((parent[vertex] ?? root) !== root) {
    const next = parent[vertex] ?? root;
    parent[vertex] = root;
    vertex = next;
  }
  return root;
}

export function countEdges(welded: Welded, degenerateRatio: number): EdgeCounts {
  const vertexCount = welded.positions.length / 3;
  const uses = new Map<number, number>();
  const parent = Uint32Array.from({ length: vertexCount }, (_, vertex) => vertex);
  const inATriangle = new Uint8Array(vertexCount);
  let degenerateTriangles = 0;

  for (let corner = 0; corner < welded.triangles.length; corner += 3) {
    const a = welded.triangles[corner] ?? 0;
    const b = welded.triangles[corner + 1] ?? 0;
    const c = welded.triangles[corner + 2] ?? 0;
    if (a === b || b === c || a === c) {
      degenerateTriangles += 1;
      continue;
    }
    if (hasNoArea(welded.positions, a, b, c, degenerateRatio)) degenerateTriangles += 1;
    for (const [from, to] of [[a, b], [b, c], [c, a]] as const) {
      const key = from < to ? from * vertexCount + to : to * vertexCount + from;
      uses.set(key, (uses.get(key) ?? 0) + (from < to ? 1 : BACKWARD_USE));
    }
    parent[findRoot(parent, a)] = findRoot(parent, b);
    parent[findRoot(parent, b)] = findRoot(parent, c);
    inATriangle[a] = inATriangle[b] = inATriangle[c] = 1;
  }

  const counts: EdgeCounts = { nonManifoldEdges: 0, boundaryEdges: 0, inconsistentEdges: 0, degenerateTriangles, parts: 0 };
  for (const packed of uses.values()) {
    const forward = packed & FORWARD_USES;
    const backward = packed >>> 16;
    if (forward + backward === 1) counts.boundaryEdges += 1;
    else if (forward + backward > 2) counts.nonManifoldEdges += 1;
    else if (forward !== backward) counts.inconsistentEdges += 1;
  }
  for (let vertex = 0; vertex < vertexCount; vertex++) if (inATriangle[vertex] && findRoot(parent, vertex) === vertex) counts.parts += 1;
  return counts;
}

export function boundsOf(positions: Float64Array): Bounds {
  const min: [number, number, number] = [0, 0, 0];
  const max: [number, number, number] = [0, 0, 0];
  for (const axis of [0, 1, 2] as const) {
    let low = Infinity;
    let high = -Infinity;
    for (let index = axis; index < positions.length; index += 3) {
      const value = positions[index] ?? 0;
      if (value < low) low = value;
      if (value > high) high = value;
    }
    if (positions.length > 0) [min[axis], max[axis]] = [low, high];
  }
  return { min, max, diagonal: Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) };
}

type Buckets = { cell: number; size: [number, number, number]; start: Uint32Array; order: Uint32Array };

function bucketVertices(positions: Float64Array, bounds: Bounds): Buckets {
  const count = positions.length / 3;
  const cell = bounds.diagonal > 0 ? bounds.diagonal / Math.max(1, Math.cbrt(count)) : 1;
  const size: [number, number, number] = [0, 1, 2].map((axis) => Math.floor(((bounds.max[axis] ?? 0) - (bounds.min[axis] ?? 0)) / cell) + 1) as [number, number, number];
  const cellOf = (vertex: number) => {
    const at = (axis: number) => Math.floor(((positions[vertex * 3 + axis] ?? 0) - (bounds.min[axis] ?? 0)) / cell);
    return (at(0) * size[1] + at(1)) * size[2] + at(2);
  };
  const start = new Uint32Array(size[0] * size[1] * size[2] + 1);
  for (let vertex = 0; vertex < count; vertex++) start[cellOf(vertex) + 1] = (start[cellOf(vertex) + 1] ?? 0) + 1;
  for (let index = 1; index < start.length; index++) start[index] = (start[index] ?? 0) + (start[index - 1] ?? 0);
  const filled = start.slice();
  const order = new Uint32Array(count);
  for (let vertex = 0; vertex < count; vertex++) {
    const slot = filled[cellOf(vertex)] ?? 0;
    order[slot] = vertex;
    filled[cellOf(vertex)] = slot + 1;
  }
  return { cell, size, start, order };
}

function distanceToNearestVertex(positions: Float64Array, bounds: Bounds, buckets: Buckets, query: readonly [number, number, number]): number {
  const { cell, size, start, order } = buckets;
  const axes = [0, 1, 2] as const;
  const home = axes.map((axis) => Math.min(size[axis] - 1, Math.max(0, Math.floor((query[axis] - bounds.min[axis]) / cell)))) as [number, number, number];
  const outsideSquared = axes.reduce<number>((sum, axis) => sum + Math.max(0, bounds.min[axis] - query[axis], query[axis] - bounds.max[axis]) ** 2, 0);
  const farthestRing = Math.max(...size);
  let nearestSquared = Infinity;
  const visit = (i: number, j: number, k: number) => {
    const bucket = (i * size[1] + j) * size[2] + k;
    for (let slot = start[bucket] ?? 0; slot < (start[bucket + 1] ?? 0); slot++) {
      const vertex = order[slot] ?? 0;
      const squared = ((positions[vertex * 3] ?? 0) - query[0]) ** 2 + ((positions[vertex * 3 + 1] ?? 0) - query[1]) ** 2 + ((positions[vertex * 3 + 2] ?? 0) - query[2]) ** 2;
      if (squared < nearestSquared) nearestSquared = squared;
    }
  };
  for (let ring = 0; ring <= farthestRing; ring++) {
    if (ring > 0 && nearestSquared <= outsideSquared + ((ring - 1) * cell) ** 2) break;
    const low = axes.map((axis) => Math.max(0, home[axis] - ring)) as [number, number, number];
    const high = axes.map((axis) => Math.min(size[axis] - 1, home[axis] + ring)) as [number, number, number];
    for (let i = low[0]; i <= high[0]; i++) {
      const onFaceI = Math.abs(i - home[0]) === ring;
      for (let j = low[1]; j <= high[1]; j++) {
        if (onFaceI || Math.abs(j - home[1]) === ring) {
          for (let k = low[2]; k <= high[2]; k++) visit(i, j, k);
          continue;
        }
        if (home[2] - ring >= 0) visit(i, j, home[2] - ring);
        if (ring > 0 && home[2] + ring < size[2]) visit(i, j, home[2] + ring);
      }
    }
  }
  return Math.sqrt(nearestSquared);
}

export function mirrorError(positions: Float64Array, bounds: Bounds, planeX: number): Symmetry {
  const count = positions.length / 3;
  if (count === 0) return { maxError: 0, meanError: 0 };
  const buckets = bucketVertices(positions, bounds);
  let maxError = 0;
  let total = 0;
  for (let vertex = 0; vertex < count; vertex++) {
    const distance = distanceToNearestVertex(positions, bounds, buckets, [2 * planeX - (positions[vertex * 3] ?? 0), positions[vertex * 3 + 1] ?? 0, positions[vertex * 3 + 2] ?? 0]);
    total += distance;
    if (distance > maxError) maxError = distance;
  }
  return { maxError, meanError: total / count };
}
