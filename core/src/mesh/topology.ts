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
    for (const vertex of primitive.triangles) {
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
      triangles.push(id);
    }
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
  const longestSquared = Math.max(
    ab[0] ** 2 + ab[1] ** 2 + ab[2] ** 2,
    ac[0] ** 2 + ac[1] ** 2 + ac[2] ** 2,
    bc[0] ** 2 + bc[1] ** 2 + bc[2] ** 2,
  );
  return doubleArea <= degenerateRatio * longestSquared;
}

const BACKWARD_USE = 1 << 16;
const FORWARD_USES = BACKWARD_USE - 1;

export function findRoot(parent: Uint32Array | number[], vertex: number): number {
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
    for (const [from, to] of [
      [a, b],
      [b, c],
      [c, a],
    ] as const) {
      const key = from < to ? from * vertexCount + to : to * vertexCount + from;
      uses.set(key, (uses.get(key) ?? 0) + (from < to ? 1 : BACKWARD_USE));
    }
    parent[findRoot(parent, a)] = findRoot(parent, b);
    parent[findRoot(parent, b)] = findRoot(parent, c);
    inATriangle[a] = inATriangle[b] = inATriangle[c] = 1;
  }

  const counts: EdgeCounts = {
    nonManifoldEdges: 0,
    boundaryEdges: 0,
    inconsistentEdges: 0,
    degenerateTriangles,
    parts: 0,
  };
  for (const packed of uses.values()) {
    const forward = packed & FORWARD_USES;
    const backward = packed >>> 16;
    if (forward + backward === 1) counts.boundaryEdges += 1;
    else if (forward + backward > 2) counts.nonManifoldEdges += 1;
    else if (forward !== backward) counts.inconsistentEdges += 1;
  }
  for (let vertex = 0; vertex < vertexCount; vertex++)
    if (inATriangle[vertex] && findRoot(parent, vertex) === vertex) counts.parts += 1;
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
  return box(min, max);
}

function box(min: [number, number, number], max: [number, number, number]): Bounds {
  return { min, max, diagonal: Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) };
}

export function boundsOfUsedVertices(model: Model): Bounds {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const primitive of model.primitives) {
    for (const vertex of primitive.triangles) {
      for (const axis of [0, 1, 2] as const) {
        const value = primitive.positions[vertex * 3 + axis] ?? 0;
        min[axis] = Math.min(min[axis], value);
        max[axis] = Math.max(max[axis], value);
      }
    }
  }
  return min[0] === Infinity ? box([0, 0, 0], [0, 0, 0]) : box(min, max);
}

type Tree = { positions: Float64Array; order: Uint32Array };

const AXES = 3;

function sortIntoTree(tree: Tree, from: number, to: number, axis: number): void {
  if (to - from < 2) return;
  const { positions, order } = tree;
  order.subarray(from, to).sort((a, b) => (positions[a * 3 + axis] ?? 0) - (positions[b * 3 + axis] ?? 0));
  const middle = (from + to) >> 1;
  sortIntoTree(tree, from, middle, (axis + 1) % AXES);
  sortIntoTree(tree, middle + 1, to, (axis + 1) % AXES);
}

function nearestSquared(
  tree: Tree,
  query: readonly [number, number, number],
  from: number,
  to: number,
  axis: number,
  best: number,
): number {
  if (from >= to) return best;
  const middle = (from + to) >> 1;
  const vertex = tree.order[middle] ?? 0;
  const at = (component: number) => tree.positions[vertex * 3 + component] ?? 0;
  const nearest = Math.min(best, (at(0) - query[0]) ** 2 + (at(1) - query[1]) ** 2 + (at(2) - query[2]) ** 2);
  const across = (query[axis] ?? 0) - at(axis);
  const next = (axis + 1) % AXES;
  const [nearFrom, nearTo, farFrom, farTo] =
    across < 0 ? [from, middle, middle + 1, to] : [middle + 1, to, from, middle];
  const onNearSide = nearestSquared(tree, query, nearFrom, nearTo, next, nearest);
  return across ** 2 < onNearSide ? nearestSquared(tree, query, farFrom, farTo, next, onNearSide) : onNearSide;
}

export function mirrorError(positions: Float64Array, planeX: number): Symmetry {
  const count = positions.length / 3;
  if (count === 0) return { maxError: 0, meanError: 0 };
  const tree: Tree = { positions, order: Uint32Array.from({ length: count }, (_, vertex) => vertex) };
  sortIntoTree(tree, 0, count, 0);
  let maxError = 0;
  let total = 0;
  for (let vertex = 0; vertex < count; vertex++) {
    const mirrored = [
      2 * planeX - (positions[vertex * 3] ?? 0),
      positions[vertex * 3 + 1] ?? 0,
      positions[vertex * 3 + 2] ?? 0,
    ] as const;
    const distance = Math.sqrt(nearestSquared(tree, mirrored, 0, count, 0, Infinity));
    total += distance;
    if (distance > maxError) maxError = distance;
  }
  return { maxError, meanError: total / count };
}
