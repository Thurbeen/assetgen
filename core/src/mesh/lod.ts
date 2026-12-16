import { loadModel, type Model, triangleCount } from "./model.ts";
import { type CheckResult, judge, result, type Rules, type Thresholds, verdict } from "./verdict.ts";

export type LodLevel = {
  file: string;
  triangles: number;
  budget: number | null;
  hasUvs: boolean;
  hasSkinWeights: boolean;
  unweightedVertices: number;
};

export type LodMetrics = {
  lods: LodLevel[];
  lodsOverBudget: number;
  lodsWithoutUvs: number;
  lodsWithoutSkinWeights: number;
};

export const LOD_RULES = {
  maxLodsWithoutUvs: {
    bound: "max",
    measure: "LODs that lost the UVs of LOD 0",
    value: (metrics) => metrics.lodsWithoutUvs,
  },
  maxLodsWithoutSkinWeights: {
    bound: "max",
    measure: "LODs that lost the skin weights of LOD 0",
    value: (metrics) => metrics.lodsWithoutSkinWeights,
  },
} satisfies Rules<LodMetrics>;

export type LodThresholds = Thresholds<typeof LOD_RULES> & { budgets?: number[] };

export class LodError extends Error {}

function everyPrimitive(model: Model, has: (primitive: Model["primitives"][number]) => boolean): boolean {
  return model.primitives.length > 0 && model.primitives.every(has);
}

export async function checkLods(files: string[], thresholds: LodThresholds = {}): Promise<CheckResult<LodMetrics>> {
  const { budgets, ...kept } = thresholds;
  if (budgets && budgets.length !== files.length)
    throw new LodError(
      `${budgets.length} budgets for ${files.length} LOD${files.length === 1 ? "" : "s"}: pass one budget per file, LOD 0 first`,
    );
  const lods: LodLevel[] = [];
  for (const [level, file] of files.entries()) {
    const model = await loadModel(file);
    const unweightedVertices = model.primitives.reduce((sum, primitive) => sum + primitive.unweightedVertices, 0);
    lods.push({
      file,
      triangles: triangleCount(model),
      budget: budgets?.[level] ?? null,
      hasUvs: everyPrimitive(model, (primitive) => primitive.uvs !== null),
      hasSkinWeights: everyPrimitive(model, (primitive) => primitive.skinned) && unweightedVertices === 0,
      unweightedVertices,
    });
  }
  const [base, ...lower] = lods;
  const metrics: LodMetrics = {
    lods,
    lodsOverBudget: lods.filter((lod) => lod.budget !== null && lod.triangles > lod.budget).length,
    lodsWithoutUvs: base?.hasUvs ? lower.filter((lod) => !lod.hasUvs).length : 0,
    lodsWithoutSkinWeights: base?.hasSkinWeights ? lower.filter((lod) => !lod.hasSkinWeights).length : 0,
  };
  const budgetVerdicts = lods.flatMap((lod, level) =>
    lod.budget === null
      ? []
      : [verdict(`budgets[${level}]`, "max", `LOD ${level} triangles`, lod.triangles, lod.budget)],
  );
  return result("lod", metrics, [...budgetVerdicts, ...judge(metrics, LOD_RULES, kept)]);
}
