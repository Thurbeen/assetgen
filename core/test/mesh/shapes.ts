import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Document, NodeIO } from "@gltf-transform/core";
import { encode } from "fast-png";

export type Point = [number, number, number];
export type Uv = [number, number];
export type Triangle = [number, number, number];

export type Shape = {
  positions: Point[];
  triangles: Triangle[];
  uvs?: Uv[];
  skinned?: boolean;
  unweightedVertex?: number;
  withoutIndices?: boolean;
  material?: string;
  baseColourPng?: Uint8Array;
  glowPng?: Uint8Array;
  glowFactor?: Point;
  hasMixedGlowWrapping?: boolean;
  vertexColour?: Point;
};

export function scratchFolder(): string {
  return mkdtempSync(join(tmpdir(), "thurcast-mesh-"));
}

const CLAMP_TO_EDGE = 33071;
const FACE_UV_CELL = 0.3;
const FACE_UV_SIZE = 0.25;
const FACE_UV_MARGIN = 0.05;

export function cube(): Shape {
  const positions: Point[] = [];
  const uvs: Uv[] = [];
  const triangles: Triangle[] = [];
  let face = 0;
  for (const axis of [0, 1, 2]) {
    for (const side of [-1, 1]) {
      const corners: Uv[] = [
        [-1, -1],
        [1, -1],
        [1, 1],
        [-1, 1],
      ];
      if (side < 0) corners.reverse();
      const first = positions.length;
      for (const [u, v] of corners) {
        const point: Point = [0, 0, 0];
        point[axis] = side;
        point[(axis + 1) % 3] = u;
        point[(axis + 2) % 3] = v;
        positions.push(point);
        uvs.push([
          FACE_UV_MARGIN + FACE_UV_CELL * (face % 3) + (FACE_UV_SIZE * (u + 1)) / 2,
          FACE_UV_MARGIN + FACE_UV_CELL * Math.floor(face / 3) + (FACE_UV_SIZE * (v + 1)) / 2,
        ]);
      }
      triangles.push([first, first + 1, first + 2], [first, first + 2, first + 3]);
      face += 1;
    }
  }
  return { positions, triangles, uvs };
}

const TOP_FACE_FIRST_TRIANGLE = 6;

export function cubeWithoutTopFace(): Shape {
  const shape = cube();
  shape.triangles.splice(TOP_FACE_FIRST_TRIANGLE, 2);
  return shape;
}

export function cubeWithFlippedTopFace(): Shape {
  const shape = cube();
  for (const index of [TOP_FACE_FIRST_TRIANGLE, TOP_FACE_FIRST_TRIANGLE + 1]) {
    const [a, b, c] = shape.triangles[index] as Triangle;
    shape.triangles[index] = [a, c, b];
  }
  return shape;
}

export function cubeWithFinOnAnEdge(): Shape {
  const shape = cube();
  const first = shape.positions.length;
  shape.positions.push([1, 1, 1], [1, 1, -1], [2, 2, 0]);
  shape.uvs?.push([0.9, 0.9], [0.95, 0.9], [0.95, 0.95]);
  shape.triangles.push([first, first + 1, first + 2]);
  return shape;
}

export function cubeWithZeroAreaTriangle(): Shape {
  const shape = cube();
  const first = shape.positions.length;
  shape.positions.push([1, 1, 1], [1, 1, 1], [1, 1, -1]);
  shape.uvs?.push([0.9, 0.9], [0.9, 0.9], [0.95, 0.9]);
  shape.triangles.push([first, first + 1, first + 2]);
  return shape;
}

export function quad(origin: Point, size: number, uvOrigin: Uv, uvSize: Uv): Shape {
  const [x, y, z] = origin;
  const [u, v] = uvOrigin;
  const [du, dv] = uvSize;
  return {
    positions: [
      [x, y, z],
      [x + size, y, z],
      [x + size, y + size, z],
      [x, y + size, z],
    ],
    uvs: [
      [u, v],
      [u + du, v],
      [u + du, v + dv],
      [u, v + dv],
    ],
    triangles: [
      [0, 1, 2],
      [0, 2, 3],
    ],
  };
}

export function grid(cells: number, extras: Pick<Shape, "skinned"> & { withUvs?: boolean } = {}): Shape {
  const positions: Point[] = [];
  const uvs: Uv[] = [];
  const triangles: Triangle[] = [];
  const side = cells + 1;
  for (let row = 0; row < side; row++) {
    for (let column = 0; column < side; column++) {
      positions.push([column / cells, row / cells, 0]);
      uvs.push([column / cells, row / cells]);
    }
  }
  for (let row = 0; row < cells; row++) {
    for (let column = 0; column < cells; column++) {
      const corner = row * side + column;
      triangles.push([corner, corner + 1, corner + side + 1], [corner, corner + side + 1, corner + side]);
    }
  }
  return {
    positions,
    triangles,
    ...(extras.withUvs === false ? {} : { uvs }),
    ...(extras.skinned ? { skinned: true } : {}),
  };
}

const MOST_SHORT_INDICES = 65_535;

export type Placement = { translation?: Point; scale?: Point };

export async function writeGlb(
  folder: string,
  name: string,
  shapes: Shape[],
  placement: Placement = {},
): Promise<string> {
  const document = new Document();
  const buffer = document.createBuffer();
  const scene = document.createScene();
  const mesh = document.createMesh(name);
  const node = document.createNode(name).setMesh(mesh);
  if (placement.translation) node.setTranslation(placement.translation);
  if (placement.scale) node.setScale(placement.scale);
  scene.addChild(node);
  const materials = new Map<string, ReturnType<Document["createMaterial"]>>();
  for (const shape of shapes) {
    const materialName = shape.material ?? "body";
    const material = materials.get(materialName) ?? document.createMaterial(materialName);
    materials.set(materialName, material);
    if (shape.baseColourPng)
      material.setBaseColorTexture(
        document.createTexture(materialName).setImage(shape.baseColourPng).setMimeType("image/png"),
      );
    if (shape.glowPng)
      material
        .setEmissiveFactor(shape.glowFactor ?? [1, 1, 1])
        .setEmissiveTexture(
          document.createTexture(`${materialName}-glow`).setImage(shape.glowPng).setMimeType("image/png"),
        );
    if (shape.hasMixedGlowWrapping) material.getEmissiveTextureInfo()?.setWrapS(CLAMP_TO_EDGE);
    const corners = shape.withoutIndices ? shape.triangles.flat() : null;
    const positions = corners ? corners.map((corner) => shape.positions[corner] ?? [0, 0, 0]) : shape.positions;
    const uvs = corners && shape.uvs ? corners.map((corner) => shape.uvs?.[corner] ?? [0, 0]) : shape.uvs;
    const primitive = document
      .createPrimitive()
      .setMaterial(material)
      .setAttribute(
        "POSITION",
        document.createAccessor().setType("VEC3").setArray(new Float32Array(positions.flat())).setBuffer(buffer),
      );
    if (!corners)
      primitive.setIndices(
        document
          .createAccessor()
          .setType("SCALAR")
          .setArray(new (positions.length > MOST_SHORT_INDICES ? Uint32Array : Uint16Array)(shape.triangles.flat()))
          .setBuffer(buffer),
      );
    if (uvs)
      primitive.setAttribute(
        "TEXCOORD_0",
        document.createAccessor().setType("VEC2").setArray(new Float32Array(uvs.flat())).setBuffer(buffer),
      );
    if (shape.vertexColour)
      primitive.setAttribute(
        "COLOR_0",
        document
          .createAccessor()
          .setType("VEC3")
          .setArray(new Float32Array(positions.flatMap(() => shape.vertexColour ?? [])))
          .setBuffer(buffer),
      );
    if (shape.skinned) {
      const count = positions.length;
      const weights = new Float32Array(count * 4);
      for (let vertex = 0; vertex < count; vertex++) weights[vertex * 4] = vertex === shape.unweightedVertex ? 0 : 1;
      primitive
        .setAttribute(
          "JOINTS_0",
          document
            .createAccessor()
            .setType("VEC4")
            .setArray(new Uint8Array(count * 4))
            .setBuffer(buffer),
        )
        .setAttribute("WEIGHTS_0", document.createAccessor().setType("VEC4").setArray(weights).setBuffer(buffer));
      const joint = document.createNode("root-bone");
      scene.addChild(joint);
      node.setSkin(document.createSkin().addJoint(joint));
    }
    mesh.addPrimitive(primitive);
  }
  const path = join(folder, `${name}.glb`);
  await new NodeIO().write(path, document);
  return path;
}

export type Rgba = [number, number, number, number];

export function writePng(
  folder: string,
  name: string,
  width: number,
  height: number,
  pixel: (x: number, y: number) => Rgba,
): string {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set(pixel(x, y), (y * width + x) * 4);
  const path = join(folder, `${name}.png`);
  writeFileSync(path, encode({ width, height, data, channels: 4, depth: 8 }));
  return path;
}

export function writePalette(folder: string, colours: string[]): string {
  const path = join(folder, "palette.json");
  writeFileSync(path, JSON.stringify(colours));
  return path;
}

export function icosphere(subdivisions: number): Shape {
  const t = (1 + Math.sqrt(5)) / 2;
  const positions: Point[] = [
    [-1, t, 0],
    [1, t, 0],
    [-1, -t, 0],
    [1, -t, 0],
    [0, -1, t],
    [0, 1, t],
    [0, -1, -t],
    [0, 1, -t],
    [t, 0, -1],
    [t, 0, 1],
    [-t, 0, -1],
    [-t, 0, 1],
  ];
  let triangles: Triangle[] = [
    [0, 11, 5],
    [0, 5, 1],
    [0, 1, 7],
    [0, 7, 10],
    [0, 10, 11],
    [1, 5, 9],
    [5, 11, 4],
    [11, 10, 2],
    [10, 7, 6],
    [7, 1, 8],
    [3, 9, 4],
    [3, 4, 2],
    [3, 2, 6],
    [3, 6, 8],
    [3, 8, 9],
    [4, 9, 5],
    [2, 4, 11],
    [6, 2, 10],
    [8, 6, 7],
    [9, 8, 1],
  ];
  const onSphere = ([x, y, z]: Point): Point => {
    const length = Math.hypot(x, y, z);
    return [x / length, y / length, z / length];
  };
  for (let step = 0; step < subdivisions; step++) {
    const middles = new Map<string, number>();
    const middle = (a: number, b: number) => {
      const key = a < b ? `${a},${b}` : `${b},${a}`;
      const known = middles.get(key);
      if (known !== undefined) return known;
      const [pa, pb] = [positions[a] as Point, positions[b] as Point];
      positions.push([(pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2, (pa[2] + pb[2]) / 2]);
      middles.set(key, positions.length - 1);
      return positions.length - 1;
    };
    triangles = triangles.flatMap(([a, b, c]): Triangle[] => {
      const [ab, bc, ca] = [middle(a, b), middle(b, c), middle(c, a)];
      return [
        [a, ab, ca],
        [b, bc, ab],
        [c, ca, bc],
        [ab, bc, ca],
      ];
    });
  }
  return { positions: positions.map(onSphere), triangles };
}

export function icosphereWithAHole(subdivisions: number): Shape {
  const shape = icosphere(subdivisions);
  return { ...shape, triangles: shape.triangles.slice(1) };
}
