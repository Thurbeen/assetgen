import { Document, NodeIO } from "@gltf-transform/core";
import type { Welded } from "./topology.ts";
import { type CheckResult, judge, result, type Rules, type Thresholds } from "./verdict.ts";

export type PolygonMesh = { positions: number[]; faces: number[][] };

export class ObjError extends Error {}

export function weldedToObj(welded: Welded): string {
  const lines: string[] = [];
  for (let vertex = 0; vertex < welded.positions.length; vertex += 3)
    lines.push(`v ${welded.positions[vertex]} ${welded.positions[vertex + 1]} ${welded.positions[vertex + 2]}`);
  for (let corner = 0; corner < welded.triangles.length; corner += 3)
    lines.push(
      `f ${(welded.triangles[corner] ?? 0) + 1} ${(welded.triangles[corner + 1] ?? 0) + 1} ${(welded.triangles[corner + 2] ?? 0) + 1}`,
    );
  return `${lines.join("\n")}\n`;
}

export function parseObj(text: string, file: string): PolygonMesh {
  const positions: number[] = [];
  const faces: number[][] = [];
  for (const line of text.split("\n")) {
    const [kind, ...fields] = line.trim().split(/\s+/);
    if (kind === "v") positions.push(...fields.slice(0, 3).map(Number));
    if (kind === "f") faces.push(fields.map((field) => Number.parseInt(field.split("/")[0] ?? "", 10) - 1));
  }
  const vertices = positions.length / 3;
  if (positions.some((value) => !Number.isFinite(value)))
    throw new ObjError(`${file} has a vertex that is not a number`);
  if (faces.some((face) => face.length < 3 || face.some((vertex) => !(vertex >= 0 && vertex < vertices))))
    throw new ObjError(`${file} has a face that names a vertex it does not have`);
  return { positions, faces };
}

export const fanTriangles = (faces: number[][]): number[] =>
  faces.flatMap((face) => face.slice(1, -1).flatMap((vertex, index) => [face[0] ?? 0, vertex, face[index + 2] ?? 0]));

export async function writePolygonGlb(mesh: PolygonMesh, path: string): Promise<void> {
  const document = new Document();
  const buffer = document.createBuffer();
  const primitive = document
    .createPrimitive()
    .setAttribute(
      "POSITION",
      document.createAccessor().setType("VEC3").setArray(Float32Array.from(mesh.positions)).setBuffer(buffer),
    )
    .setIndices(
      document
        .createAccessor()
        .setType("SCALAR")
        .setArray(Uint32Array.from(fanTriangles(mesh.faces)))
        .setBuffer(buffer),
    );
  const node = document.createNode("retopo").setMesh(document.createMesh("retopo").addPrimitive(primitive));
  document.createScene().addChild(node);
  await new NodeIO().write(path, document);
}

export type QuadMetrics = { faces: number; quads: number; quadFraction: number };

export const QUAD_RULES = {
  minQuadFraction: {
    bound: "min",
    measure: "the fraction of faces that are quads",
    value: (metrics) => (metrics.faces > 0 ? metrics.quadFraction : null),
  },
} satisfies Rules<QuadMetrics>;

export type QuadThresholds = Thresholds<typeof QUAD_RULES>;

export function checkQuads(mesh: PolygonMesh, thresholds: QuadThresholds): CheckResult<QuadMetrics> {
  const quads = mesh.faces.filter((face) => face.length === 4).length;
  const metrics = {
    faces: mesh.faces.length,
    quads,
    quadFraction: mesh.faces.length > 0 ? quads / mesh.faces.length : 0,
  };
  return result("quads", metrics, judge(metrics, QUAD_RULES, thresholds));
}
