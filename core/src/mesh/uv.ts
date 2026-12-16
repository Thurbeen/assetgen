import { loadModel, type Model, type Primitive } from "./model.ts";
import { findRoot } from "./topology.ts";
import {
  CheckError,
  type CheckResult,
  judge,
  judgeModelWithoutTriangles,
  result,
  type Rules,
  type Thresholds,
} from "./verdict.ts";

export type TextureSize = { width: number; height: number };

export type UvOptions = { textureSize: TextureSize; paddingPx: number };

export type IslandOverlap = { islands: [number, number]; pixels: number };

export type CloseIslands = { islands: [number, number]; gapPx: number };

export type UvMetrics = {
  file: string;
  textureSize: TextureSize;
  paddingPx: number;
  triangles: number;
  unmappedTriangles: number;
  zeroAreaUvTriangles: number;
  uvTrianglesOutsideUnitSquare: number;
  stretchL2: number | null;
  stretchLinf: number | null;
  anisotropyMax: number | null;
  anisotropyMean: number | null;
  texelDensityMean: number | null;
  texelDensityMin: number | null;
  texelDensityMax: number | null;
  texelDensitySpread: number | null;
  islands: number;
  overlapPixels: number;
  overlappingIslandPairs: number;
  overlaps: IslandOverlap[];
  islandPairsWithinPadding: number;
  minIslandGapPx: number | null;
  closeIslands: CloseIslands[];
};

export const UV_RULES = {
  maxStretchL2: { bound: "max", measure: "L2 stretch", value: (metrics) => metrics.stretchL2 },
  maxStretchLinf: { bound: "max", measure: "L-infinity stretch", value: (metrics) => metrics.stretchLinf },
  maxAnisotropy: {
    bound: "max",
    measure: "largest stretch factor of a triangle",
    value: (metrics) => metrics.anisotropyMax,
  },
  minTexelDensity: { bound: "min", measure: "lowest texel density", value: (metrics) => metrics.texelDensityMin },
  maxTexelDensitySpread: {
    bound: "max",
    measure: "texel density spread",
    value: (metrics) => metrics.texelDensitySpread,
  },
  maxOverlapPixels: {
    bound: "max",
    measure: "pixels covered by two islands",
    value: (metrics) => metrics.overlapPixels,
  },
  maxOverlappingIslandPairs: {
    bound: "max",
    measure: "overlapping island pairs",
    value: (metrics) => metrics.overlappingIslandPairs,
  },
  maxIslandPairsWithinPadding: {
    bound: "max",
    measure: "island pairs closer than the padding",
    value: (metrics) => metrics.islandPairsWithinPadding,
  },
  maxUnmappedTriangles: {
    bound: "max",
    measure: "triangles with no UVs",
    value: (metrics) => metrics.unmappedTriangles,
  },
  maxZeroAreaUvTriangles: {
    bound: "max",
    measure: "triangles with no area in the texture",
    value: (metrics) => metrics.zeroAreaUvTriangles,
  },
  maxUvTrianglesOutsideUnitSquare: {
    bound: "max",
    measure: "triangles with UVs outside 0 to 1",
    value: (metrics) => metrics.uvTrianglesOutsideUnitSquare,
  },
} satisfies Rules<UvMetrics>;

export type UvThresholds = Thresholds<typeof UV_RULES>;

const LISTED_PAIRS = 20;
const NO_AREA_RATIO = 1e-12;
const UNIT_SQUARE_SLACK = 1e-6;
export const LARGEST_TEXTURE_SIDE = 8192;
const NO_ISLAND = -1;

type MappedTriangle = {
  material: number;
  island: number;
  pixels: [number, number, number, number, number, number];
  area: number;
  areaPx: number;
  largestSingular: number;
  smallestSingular: number;
  meanSquaredSingular: number;
};

type Mapping = {
  triangles: MappedTriangle[];
  islands: number;
  unmappedTriangles: number;
  zeroAreaUvTriangles: number;
  uvTrianglesOutsideUnitSquare: number;
};

function mapTriangle(
  primitive: Primitive,
  uvs: Float32Array,
  corners: readonly [number, number, number],
  size: TextureSize,
): Omit<MappedTriangle, "island" | "material"> | "no-area" {
  const point = (corner: number) =>
    [
      primitive.positions[corner * 3] ?? 0,
      primitive.positions[corner * 3 + 1] ?? 0,
      primitive.positions[corner * 3 + 2] ?? 0,
    ] as const;
  const [q1, q2, q3] = [point(corners[0]), point(corners[1]), point(corners[2])];
  const [s1, s2, s3] = corners.map((corner) => (uvs[corner * 2] ?? 0) * size.width) as [number, number, number];
  const [t1, t2, t3] = corners.map((corner) => (uvs[corner * 2 + 1] ?? 0) * size.height) as [number, number, number];
  const doubleAreaPx = (s2 - s1) * (t3 - t1) - (s3 - s1) * (t2 - t1);
  const longestPxSquared = Math.max(
    (s2 - s1) ** 2 + (t2 - t1) ** 2,
    (s3 - s1) ** 2 + (t3 - t1) ** 2,
    (s3 - s2) ** 2 + (t3 - t2) ** 2,
  );
  const ab = [q2[0] - q1[0], q2[1] - q1[1], q2[2] - q1[2]] as const;
  const ac = [q3[0] - q1[0], q3[1] - q1[1], q3[2] - q1[2]] as const;
  const area =
    Math.hypot(ab[1] * ac[2] - ab[2] * ac[1], ab[2] * ac[0] - ab[0] * ac[2], ab[0] * ac[1] - ab[1] * ac[0]) / 2;
  if (Math.abs(doubleAreaPx) <= NO_AREA_RATIO * longestPxSquared || area === 0) return "no-area";

  const alongS = [0, 1, 2].map(
    (axis) => ((q1[axis] ?? 0) * (t2 - t3) + (q2[axis] ?? 0) * (t3 - t1) + (q3[axis] ?? 0) * (t1 - t2)) / doubleAreaPx,
  );
  const alongT = [0, 1, 2].map(
    (axis) => ((q1[axis] ?? 0) * (s3 - s2) + (q2[axis] ?? 0) * (s1 - s3) + (q3[axis] ?? 0) * (s2 - s1)) / doubleAreaPx,
  );
  const dot = (left: number[], right: number[]) =>
    left.reduce((sum, value, axis) => sum + value * (right[axis] ?? 0), 0);
  const a = dot(alongS, alongS);
  const b = dot(alongS, alongT);
  const c = dot(alongT, alongT);
  const spread = Math.sqrt((a - c) ** 2 + 4 * b ** 2);
  return {
    pixels: [s1, t1, s2, t2, s3, t3],
    area,
    areaPx: Math.abs(doubleAreaPx) / 2,
    largestSingular: Math.sqrt((a + c + spread) / 2),
    smallestSingular: Math.sqrt(Math.max(0, a + c - spread) / 2),
    meanSquaredSingular: (a + c) / 2,
  };
}

function mapModel(model: Model, size: TextureSize): Mapping {
  const mapping: Mapping = {
    triangles: [],
    islands: 0,
    unmappedTriangles: 0,
    zeroAreaUvTriangles: 0,
    uvTrianglesOutsideUnitSquare: 0,
  };
  const vertexIds = new Map<string, number>();
  const parent: number[] = [];
  const cornersOf: [number, number, number][] = [];

  for (const primitive of model.primitives) {
    const { uvs, positions, triangles } = primitive;
    if (!uvs) {
      mapping.unmappedTriangles += triangles.length / 3;
      continue;
    }
    const vertexId = (corner: number) => {
      const key = `${primitive.material}|${positions[corner * 3]},${positions[corner * 3 + 1]},${positions[corner * 3 + 2]}|${uvs[corner * 2]},${uvs[corner * 2 + 1]}`;
      let id = vertexIds.get(key);
      if (id === undefined) {
        id = vertexIds.size;
        vertexIds.set(key, id);
        parent.push(id);
      }
      return id;
    };
    for (let index = 0; index < triangles.length; index += 3) {
      const corners = [triangles[index] ?? 0, triangles[index + 1] ?? 0, triangles[index + 2] ?? 0] as const;
      const outside = corners.some((corner) =>
        [uvs[corner * 2] ?? 0, uvs[corner * 2 + 1] ?? 0].some(
          (value) => value < -UNIT_SQUARE_SLACK || value > 1 + UNIT_SQUARE_SLACK,
        ),
      );
      if (outside) mapping.uvTrianglesOutsideUnitSquare += 1;
      const mapped = mapTriangle(primitive, uvs, corners, size);
      if (mapped === "no-area") {
        mapping.zeroAreaUvTriangles += 1;
        continue;
      }
      const ids = corners.map(vertexId) as [number, number, number];
      parent[findRoot(parent, ids[0])] = findRoot(parent, ids[1]);
      parent[findRoot(parent, ids[1])] = findRoot(parent, ids[2]);
      cornersOf.push(ids);
      mapping.triangles.push({ ...mapped, material: primitive.material, island: NO_ISLAND });
    }
  }

  const islandOfRoot = new Map<number, number>();
  mapping.triangles.forEach((triangle, index) => {
    const root = findRoot(parent, cornersOf[index]?.[0] ?? 0);
    const island = islandOfRoot.get(root) ?? islandOfRoot.size;
    islandOfRoot.set(root, island);
    triangle.island = island;
  });
  mapping.islands = islandOfRoot.size;
  return mapping;
}

type Stretch = Pick<
  UvMetrics,
  | "stretchL2"
  | "stretchLinf"
  | "anisotropyMax"
  | "anisotropyMean"
  | "texelDensityMean"
  | "texelDensityMin"
  | "texelDensityMax"
  | "texelDensitySpread"
>;

const NOT_MEASURED: Stretch = {
  stretchL2: null,
  stretchLinf: null,
  anisotropyMax: null,
  anisotropyMean: null,
  texelDensityMean: null,
  texelDensityMin: null,
  texelDensityMax: null,
  texelDensitySpread: null,
};

function measureStretch(triangles: MappedTriangle[]): Stretch {
  if (triangles.length === 0) return NOT_MEASURED;
  let area = 0;
  let areaPx = 0;
  for (const triangle of triangles) {
    area += triangle.area;
    areaPx += triangle.areaPx;
  }
  const unitsPerPixel = Math.sqrt(area / areaPx);
  let squaredL2 = 0;
  let stretchLinf = 0;
  let anisotropyMax = 0;
  let anisotropySum = 0;
  let densitySum = 0;
  let densitySquaredSum = 0;
  let texelDensityMin = Infinity;
  let texelDensityMax = 0;
  for (const triangle of triangles) {
    squaredL2 += (triangle.meanSquaredSingular / unitsPerPixel ** 2) * triangle.area;
    stretchLinf = Math.max(stretchLinf, triangle.largestSingular / unitsPerPixel);
    const anisotropy = triangle.largestSingular / triangle.smallestSingular;
    anisotropyMax = Math.max(anisotropyMax, anisotropy);
    anisotropySum += anisotropy * triangle.area;
    const density = Math.sqrt(triangle.areaPx / triangle.area);
    densitySum += density * triangle.area;
    densitySquaredSum += density ** 2 * triangle.area;
    texelDensityMin = Math.min(texelDensityMin, density);
    texelDensityMax = Math.max(texelDensityMax, density);
  }
  const texelDensityMean = densitySum / area;
  const variance = Math.max(0, densitySquaredSum / area - texelDensityMean ** 2);
  return {
    stretchL2: Math.sqrt(squaredL2 / area),
    stretchLinf,
    anisotropyMax,
    anisotropyMean: anisotropySum / area,
    texelDensityMean,
    texelDensityMin,
    texelDensityMax,
    texelDensitySpread: Math.sqrt(variance) / texelDensityMean,
  };
}

type Islands = Pick<
  UvMetrics,
  | "overlapPixels"
  | "overlappingIslandPairs"
  | "overlaps"
  | "islandPairsWithinPadding"
  | "minIslandGapPx"
  | "closeIslands"
>;

function pairKey(first: number, second: number): string {
  return first < second ? `${first},${second}` : `${second},${first}`;
}

function pairOf(key: string): [number, number] {
  const [first = 0, second = 0] = key.split(",").map(Number);
  return [first, second];
}

type Corner = readonly [number, number];

function comesFirst(a: Corner, b: Corner): boolean {
  return a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
}

function sideOfEdge(from: Corner, to: Corner, x: number, y: number): number {
  const [first, second, sign] = comesFirst(from, to) ? [from, to, 1] : [to, from, -1];
  return sign * ((second[0] - first[0]) * (y - first[1]) - (x - first[0]) * (second[1] - first[1]));
}

function covers(corners: readonly [Corner, Corner, Corner], x: number, y: number): boolean {
  return corners.every((from, index) => {
    const to = corners[(index + 1) % 3] ?? from;
    const side = sideOfEdge(from, to, x, y);
    return side > 0 || (side === 0 && comesFirst(from, to));
  });
}

export const ISLANDS_KEPT_PER_PIXEL = 4;

type Raster = { layers: Int32Array[]; lastIslandNotKept: Int32Array | null; overlapPixels: number };

function addToPixel(
  raster: Raster,
  pixel: number,
  island: number,
  pixels: number,
  overlapPixelsOfPair: Map<string, number>,
): void {
  const kept: number[] = [];
  for (const layer of raster.layers) {
    const there = layer[pixel] ?? NO_ISLAND;
    if (there === island) return;
    if (there === NO_ISLAND) break;
    kept.push(there);
  }
  if (kept.length === ISLANDS_KEPT_PER_PIXEL) {
    raster.lastIslandNotKept ??= new Int32Array(pixels).fill(NO_ISLAND);
    if (raster.lastIslandNotKept[pixel] === island) return;
    raster.lastIslandNotKept[pixel] = island;
  }
  for (const other of kept)
    overlapPixelsOfPair.set(pairKey(other, island), (overlapPixelsOfPair.get(pairKey(other, island)) ?? 0) + 1);
  if (kept.length === 1) raster.overlapPixels += 1;
  if (kept.length === ISLANDS_KEPT_PER_PIXEL) return;
  if (kept.length === raster.layers.length) raster.layers.push(new Int32Array(pixels).fill(NO_ISLAND));
  const layer = raster.layers[kept.length];
  if (layer) layer[pixel] = island;
}

function rasterise(
  triangles: MappedTriangle[],
  size: TextureSize,
  overlapPixelsOfPair: Map<string, number>,
): { owner: Int32Array; overlapPixels: number } {
  const pixels = size.width * size.height;
  const owner = new Int32Array(pixels).fill(NO_ISLAND);
  const raster: Raster = { layers: [owner], lastIslandNotKept: null, overlapPixels: 0 };
  const islandByIsland = [...triangles].sort((a, b) => a.island - b.island);
  for (const {
    island,
    pixels: [x1, y1, x2, y2, x3, y3],
  } of islandByIsland) {
    const turnsLeft = (x2 - x1) * (y3 - y1) - (x3 - x1) * (y2 - y1) > 0;
    const corners: [Corner, Corner, Corner] = turnsLeft
      ? [
          [x1, y1],
          [x2, y2],
          [x3, y3],
        ]
      : [
          [x1, y1],
          [x3, y3],
          [x2, y2],
        ];
    const firstColumn = Math.max(0, Math.floor(Math.min(x1, x2, x3)));
    const lastColumn = Math.min(size.width - 1, Math.ceil(Math.max(x1, x2, x3)));
    const firstRow = Math.max(0, Math.floor(Math.min(y1, y2, y3)));
    const lastRow = Math.min(size.height - 1, Math.ceil(Math.max(y1, y2, y3)));
    for (let row = firstRow; row <= lastRow; row++) {
      for (let column = firstColumn; column <= lastColumn; column++) {
        if (covers(corners, column + 0.5, row + 0.5))
          addToPixel(raster, row * size.width + column, island, pixels, overlapPixelsOfPair);
      }
    }
  }
  return { owner, overlapPixels: raster.overlapPixels };
}

function gapsWithinPadding(
  owner: Int32Array,
  size: TextureSize,
  paddingPx: number,
  gapOfPair: Map<string, number>,
): void {
  const reach = Math.min(Math.ceil(paddingPx), Math.max(size.width, size.height));
  if (reach <= 0) return;
  const at = (column: number, row: number) =>
    column < 0 || row < 0 || column >= size.width || row >= size.height
      ? NO_ISLAND
      : (owner[row * size.width + column] ?? NO_ISLAND);
  for (let row = 0; row < size.height; row++) {
    for (let column = 0; column < size.width; column++) {
      const island = at(column, row);
      if (island === NO_ISLAND) continue;
      const onTheBorder =
        at(column - 1, row) !== island ||
        at(column + 1, row) !== island ||
        at(column, row - 1) !== island ||
        at(column, row + 1) !== island;
      if (!onTheBorder) continue;
      for (let down = -reach; down <= reach; down++) {
        for (let across = -reach; across <= reach; across++) {
          const other = at(column + across, row + down);
          if (other <= island) continue;
          const gap = Math.max(Math.abs(across), Math.abs(down)) - 1;
          const key = pairKey(island, other);
          if (gap < paddingPx && gap < (gapOfPair.get(key) ?? Infinity)) gapOfPair.set(key, gap);
        }
      }
    }
  }
}

function measureIslands(triangles: MappedTriangle[], options: UvOptions): Islands {
  const overlapPixelsOfPair = new Map<string, number>();
  const gapOfPair = new Map<string, number>();
  let overlapPixels = 0;
  for (const material of new Set(triangles.map((triangle) => triangle.material))) {
    const raster = rasterise(
      triangles.filter((triangle) => triangle.material === material),
      options.textureSize,
      overlapPixelsOfPair,
    );
    overlapPixels += raster.overlapPixels;
    gapsWithinPadding(raster.owner, options.textureSize, options.paddingPx, gapOfPair);
  }
  const overlaps = [...overlapPixelsOfPair]
    .map(([key, pixels]) => ({ islands: pairOf(key), pixels }))
    .sort((a, b) => b.pixels - a.pixels || a.islands[0] - b.islands[0] || a.islands[1] - b.islands[1]);
  const closeIslands = [...gapOfPair]
    .map(([key, gapPx]) => ({ islands: pairOf(key), gapPx }))
    .sort((a, b) => a.gapPx - b.gapPx);
  return {
    overlapPixels,
    overlappingIslandPairs: overlaps.length,
    overlaps: overlaps.slice(0, LISTED_PAIRS),
    islandPairsWithinPadding: closeIslands.length,
    minIslandGapPx: closeIslands[0]?.gapPx ?? null,
    closeIslands: closeIslands.slice(0, LISTED_PAIRS),
  };
}

function refuseUndrawable({ textureSize: { width, height }, paddingPx }: UvOptions): void {
  const sides = [width, height];
  if (!sides.every((side) => Number.isInteger(side) && side > 0))
    throw new CheckError(`a texture of ${width}x${height} is not a size in whole pixels`);
  if (sides.some((side) => side > LARGEST_TEXTURE_SIDE))
    throw new CheckError(
      `a texture of ${width}x${height} is too large to draw the islands: the longest side read is ${LARGEST_TEXTURE_SIDE} pixels`,
    );
  if (!(paddingPx >= 0)) throw new CheckError(`a padding of ${paddingPx} pixels is not a gap: pass 0 or more`);
}

export async function checkUvs(
  file: string,
  thresholds: UvThresholds,
  options: UvOptions,
): Promise<CheckResult<UvMetrics>> {
  refuseUndrawable(options);
  const model = await loadModel(file);
  const mapping = mapModel(model, options.textureSize);
  const metrics: UvMetrics = {
    file,
    textureSize: options.textureSize,
    paddingPx: options.paddingPx,
    triangles: model.primitives.reduce((sum, primitive) => sum + primitive.triangles.length / 3, 0),
    unmappedTriangles: mapping.unmappedTriangles,
    zeroAreaUvTriangles: mapping.zeroAreaUvTriangles,
    uvTrianglesOutsideUnitSquare: mapping.uvTrianglesOutsideUnitSquare,
    ...measureStretch(mapping.triangles),
    islands: mapping.islands,
    ...measureIslands(mapping.triangles, options),
  };
  return result(
    "uv",
    metrics,
    metrics.triangles === 0 ? judgeModelWithoutTriangles(UV_RULES, thresholds) : judge(metrics, UV_RULES, thresholds),
  );
}
