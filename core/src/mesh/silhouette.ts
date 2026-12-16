import { type Image, ImageError, readPng } from "./image.ts";
import { coloursOnPalette, type Palette } from "./palette.ts";
import { CheckError, type CheckResult, judge, result, type Rules, type Thresholds } from "./verdict.ts";

export type SilhouetteMetrics = {
  render: string;
  concept: string;
  width: number;
  height: number;
  alphaCutoff: number;
  renderPixels: number;
  conceptPixels: number;
  intersectionPixels: number;
  unionPixels: number;
  iou: number;
  paletteHistogramDistance: number | null;
};

export const SILHOUETTE_RULES = {
  minIou: { bound: "min", measure: "silhouette overlap", value: (metrics) => metrics.iou },
  maxPaletteHistogramDistance: {
    bound: "max",
    measure: "palette histogram distance",
    value: (metrics) => metrics.paletteHistogramDistance,
  },
} satisfies Rules<SilhouetteMetrics>;

export type SilhouetteThresholds = Thresholds<typeof SILHOUETTE_RULES>;

export type SilhouetteOptions = { palette?: Palette; alphaCutoff?: number };

export const DEFAULT_ALPHA_CUTOFF = 128;

function paletteShares(image: Image, palette: Palette, alphaCutoff: number): number[] {
  const shares = palette.colours.map(() => 0);
  let total = 0;
  for (const { nearest, pixels } of coloursOnPalette(image, palette, (alpha) => alpha >= alphaCutoff)) {
    shares[nearest.index] = (shares[nearest.index] ?? 0) + pixels;
    total += pixels;
  }
  return total > 0 ? shares.map((pixels) => pixels / total) : shares;
}

function histogramDistance(
  render: Image,
  concept: Image,
  palette: Palette,
  alphaCutoff: number,
  emptySides: number,
): number {
  if (emptySides > 0) return emptySides === 2 ? 0 : 1;
  const conceptShares = paletteShares(concept, palette, alphaCutoff);
  return (
    paletteShares(render, palette, alphaCutoff).reduce(
      (sum, share, index) => sum + Math.abs(share - (conceptShares[index] ?? 0)),
      0,
    ) / 2
  );
}

export async function checkSilhouette(
  renderFile: string,
  conceptFile: string,
  thresholds: SilhouetteThresholds = {},
  options: SilhouetteOptions = {},
): Promise<CheckResult<SilhouetteMetrics>> {
  const alphaCutoff = options.alphaCutoff ?? DEFAULT_ALPHA_CUTOFF;
  if (!Number.isInteger(alphaCutoff) || alphaCutoff < 0 || alphaCutoff > 255)
    throw new CheckError(`an alpha cutoff of ${alphaCutoff} is not an alpha value: pass a whole number from 0 to 255`);
  const render = readPng(renderFile);
  const concept = readPng(conceptFile);
  if (render.width !== concept.width || render.height !== concept.height) {
    throw new ImageError(
      `${renderFile} is ${render.width}x${render.height} and ${conceptFile} is ${concept.width}x${concept.height}; a silhouette overlap needs two images of the same size`,
    );
  }
  let renderPixels = 0;
  let conceptPixels = 0;
  let intersectionPixels = 0;
  for (let offset = 3; offset < render.rgba.length; offset += 4) {
    const inRender = (render.rgba[offset] ?? 0) >= alphaCutoff;
    const inConcept = (concept.rgba[offset] ?? 0) >= alphaCutoff;
    if (inRender) renderPixels += 1;
    if (inConcept) conceptPixels += 1;
    if (inRender && inConcept) intersectionPixels += 1;
  }
  const unionPixels = renderPixels + conceptPixels - intersectionPixels;
  const emptySides = Number(renderPixels === 0) + Number(conceptPixels === 0);
  const metrics: SilhouetteMetrics = {
    render: renderFile,
    concept: conceptFile,
    width: render.width,
    height: render.height,
    alphaCutoff,
    renderPixels,
    conceptPixels,
    intersectionPixels,
    unionPixels,
    iou: unionPixels === 0 ? 1 : intersectionPixels / unionPixels,
    paletteHistogramDistance: options.palette
      ? histogramDistance(render, concept, options.palette, alphaCutoff, emptySides)
      : null,
  };
  return result("silhouette", metrics, judge(metrics, SILHOUETTE_RULES, thresholds));
}
