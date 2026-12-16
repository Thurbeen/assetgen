import { ACCEPTED_BY_MANIFOLD, manifoldStatus } from "./manifold.ts";
import { loadModel, triangleCount } from "./model.ts";
import { boundsOfUsedVertices, countEdges, mirrorError, weld } from "./topology.ts";
import {
  CheckError,
  type CheckResult,
  judge,
  judgeModelWithoutTriangles,
  result,
  type Rules,
  type Thresholds,
} from "./verdict.ts";

export type MeshMetrics = {
  file: string;
  triangles: number;
  vertices: number;
  weldedVertices: number;
  meshNodes: number;
  primitives: number;
  skippedPrimitives: number;
  materials: number;
  parts: number;
  nonManifoldEdges: number;
  boundaryEdges: number;
  inconsistentEdges: number;
  degenerateTriangles: number;
  boundsMin: [number, number, number];
  boundsMax: [number, number, number];
  symmetryPlaneX: number;
  symmetryMaxError: number;
  symmetryMeanError: number;
  symmetryRelativeError: number;
  manifold3d: { status: string; agrees: boolean };
};

export const MESH_RULES = {
  maxNonManifoldEdges: { bound: "max", measure: "non-manifold edges", value: (metrics) => metrics.nonManifoldEdges },
  maxBoundaryEdges: { bound: "max", measure: "boundary edges", value: (metrics) => metrics.boundaryEdges },
  maxInconsistentEdges: {
    bound: "max",
    measure: "edges with inconsistent winding",
    value: (metrics) => metrics.inconsistentEdges,
  },
  maxDegenerateTriangles: {
    bound: "max",
    measure: "degenerate triangles",
    value: (metrics) => metrics.degenerateTriangles,
  },
  maxTriangles: { bound: "max", measure: "triangles", value: (metrics) => metrics.triangles },
  maxSymmetryRelativeError: {
    bound: "max",
    measure: "left-right symmetry error, relative to the bounding box diagonal,",
    value: (metrics) => metrics.symmetryRelativeError,
  },
  maxParts: { bound: "max", measure: "parts", value: (metrics) => metrics.parts },
  maxMaterials: { bound: "max", measure: "materials", value: (metrics) => metrics.materials },
  maxPrimitives: { bound: "max", measure: "primitives", value: (metrics) => metrics.primitives },
} satisfies Rules<MeshMetrics>;

export type MeshThresholds = Thresholds<typeof MESH_RULES>;

export type MeshOptions = {
  symmetryPlaneX?: number;
  weldTolerance?: number;
  degenerateRatio?: number;
};

export const DEFAULT_DEGENERATE_RATIO = 1e-12;

export async function checkMesh(
  file: string,
  thresholds: MeshThresholds = {},
  options: MeshOptions = {},
): Promise<CheckResult<MeshMetrics>> {
  const weldTolerance = options.weldTolerance ?? 0;
  if (!(weldTolerance >= 0))
    throw new CheckError(`a weld tolerance of ${weldTolerance} is not a distance: pass 0 or more`);
  const model = await loadModel(file);
  const welded = weld(model, weldTolerance);
  const edges = countEdges(welded, options.degenerateRatio ?? DEFAULT_DEGENERATE_RATIO);
  const bounds = boundsOfUsedVertices(model);
  const symmetryPlaneX = options.symmetryPlaneX ?? 0;
  const symmetry = mirrorError(welded.positions, symmetryPlaneX);
  const status = await manifoldStatus(welded);
  const closedAndOriented = edges.nonManifoldEdges + edges.boundaryEdges + edges.inconsistentEdges === 0;
  const metrics: MeshMetrics = {
    file,
    triangles: triangleCount(model),
    vertices: model.primitives.reduce((sum, primitive) => sum + primitive.positions.length / 3, 0),
    weldedVertices: welded.positions.length / 3,
    meshNodes: model.meshNodes,
    primitives: model.primitives.length,
    skippedPrimitives: model.skippedPrimitives,
    materials: model.materials,
    ...edges,
    boundsMin: bounds.min,
    boundsMax: bounds.max,
    symmetryPlaneX,
    symmetryMaxError: symmetry.maxError,
    symmetryMeanError: symmetry.meanError,
    symmetryRelativeError: bounds.diagonal > 0 ? symmetry.maxError / bounds.diagonal : 0,
    manifold3d: { status, agrees: closedAndOriented === (status === ACCEPTED_BY_MANIFOLD) },
  };
  return result(
    "mesh",
    metrics,
    metrics.triangles === 0
      ? judgeModelWithoutTriangles(MESH_RULES, thresholds)
      : judge(metrics, MESH_RULES, thresholds),
  );
}
