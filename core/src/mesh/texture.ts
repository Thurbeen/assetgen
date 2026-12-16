import { decodePng, type Image, ImageError, readPng } from "./image.ts";
import { loadModel } from "./model.ts";
import { coloursOnPalette, type Palette } from "./palette.ts";
import { type CheckResult, judge, result, type Rules, type Thresholds } from "./verdict.ts";

export type MapMetrics = {
  name: string;
  width: number;
  height: number;
  opaquePixels: number;
  paletteDistanceMean: number | null;
  paletteDistanceMax: number | null;
};

export type TextureMetrics = {
  files: string[];
  materials: number | null;
  paletteColours: number;
  maps: MapMetrics[];
  atlasWidth: number | null;
  atlasHeight: number | null;
  atlasLongestSide: number | null;
  atlasShortestSide: number | null;
  paletteDistanceMean: number | null;
  paletteDistanceMax: number | null;
};

export const TEXTURE_RULES = {
  maxPaletteDistanceMean: {
    bound: "max",
    measure: "mean distance to the palette",
    value: (metrics) => metrics.paletteDistanceMean,
  },
  maxPaletteDistanceMax: {
    bound: "max",
    measure: "largest distance to the palette",
    value: (metrics) => metrics.paletteDistanceMax,
  },
  maxAtlasSize: { bound: "max", measure: "longest atlas side in pixels", value: (metrics) => metrics.atlasLongestSide },
  minAtlasSize: {
    bound: "min",
    measure: "shortest atlas side in pixels",
    value: (metrics) => metrics.atlasShortestSide,
  },
  maxMaterials: { bound: "max", measure: "materials", value: (metrics) => metrics.materials },
} satisfies Rules<TextureMetrics>;

export type TextureThresholds = Thresholds<typeof TEXTURE_RULES>;

export type TextureOptions = { palette: Palette | null };

const MODEL_FILE = /\.(glb|gltf)$/i;
const PNG = "image/png";

type Measured = { map: MapMetrics; distanceSum: number };

function measureMap(image: Image, palette: Palette | null): Measured {
  const size = { name: image.name, width: image.width, height: image.height };
  if (!palette) {
    let opaquePixels = 0;
    for (let offset = 3; offset < image.rgba.length; offset += 4) if ((image.rgba[offset] ?? 0) > 0) opaquePixels += 1;
    return { map: { ...size, opaquePixels, paletteDistanceMean: null, paletteDistanceMax: null }, distanceSum: 0 };
  }
  let opaquePixels = 0;
  let distanceSum = 0;
  let paletteDistanceMax = 0;
  for (const { nearest, pixels } of coloursOnPalette(image, palette, (alpha) => alpha > 0)) {
    opaquePixels += pixels;
    distanceSum += nearest.distance * pixels;
    paletteDistanceMax = Math.max(paletteDistanceMax, nearest.distance);
  }
  const measured = opaquePixels > 0;
  return {
    map: {
      ...size,
      opaquePixels,
      paletteDistanceMean: measured ? distanceSum / opaquePixels : null,
      paletteDistanceMax: measured ? paletteDistanceMax : null,
    },
    distanceSum,
  };
}

export async function checkTextures(
  files: string[],
  thresholds: TextureThresholds,
  options: TextureOptions,
): Promise<CheckResult<TextureMetrics>> {
  const images: Image[] = [];
  let materials: number | null = null;
  for (const file of files) {
    if (!MODEL_FILE.test(file)) {
      images.push(readPng(file));
      continue;
    }
    const model = await loadModel(file);
    materials = (materials ?? 0) + model.materials;
    for (const embedded of model.baseColourImages) {
      if (embedded.mimeType !== PNG)
        throw new ImageError(`${file}: ${embedded.name} is ${embedded.mimeType}; only PNG maps are read`);
      images.push(decodePng(embedded.bytes, `${file}: ${embedded.name}`));
    }
  }
  const measured = images.map((image) => measureMap(image, options.palette));
  const maps = measured.map((each) => each.map);
  const largest = maps.reduce<MapMetrics | null>(
    (best, map) => (best && best.width * best.height >= map.width * map.height ? best : map),
    null,
  );
  const opaquePixels = maps.reduce((sum, map) => sum + map.opaquePixels, 0);
  const compared = options.palette !== null && opaquePixels > 0;
  const metrics: TextureMetrics = {
    files,
    materials,
    paletteColours: options.palette?.colours.length ?? 0,
    maps,
    atlasWidth: largest?.width ?? null,
    atlasHeight: largest?.height ?? null,
    atlasLongestSide: maps.length > 0 ? Math.max(...maps.map((map) => Math.max(map.width, map.height))) : null,
    atlasShortestSide: maps.length > 0 ? Math.min(...maps.map((map) => Math.min(map.width, map.height))) : null,
    paletteDistanceMean: compared ? measured.reduce((sum, each) => sum + each.distanceSum, 0) / opaquePixels : null,
    paletteDistanceMax: compared ? Math.max(...maps.map((map) => map.paletteDistanceMax ?? 0)) : null,
  };
  return result("texture", metrics, judge(metrics, TEXTURE_RULES, thresholds));
}
