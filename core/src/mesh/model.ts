import {
  type Accessor,
  type Document,
  type Primitive as GltfPrimitive,
  Logger,
  NodeIO,
  type Texture,
} from "@gltf-transform/core";

export type Primitive = {
  node: string;
  material: number;
  positions: Float64Array;
  triangles: Uint32Array;
  uvs: Float32Array | null;
  skinned: boolean;
  unweightedVertices: number;
};

export type EmbeddedImage = { name: string; mimeType: string; bytes: Uint8Array };

export type Model = {
  file: string;
  primitives: Primitive[];
  meshNodes: number;
  materials: number;
  skippedPrimitives: number;
  baseColourImages: EmbeddedImage[];
};

export class ModelError extends Error {}

const TRIANGLES_MODE = 4;
const NO_MATERIAL = -1;

async function readDocument(file: string): Promise<Document> {
  try {
    return await new NodeIO().setLogger(new Logger(Logger.Verbosity.SILENT)).read(file);
  } catch (error) {
    throw new ModelError(`${file} is not a glTF or glb file this reader can load: ${(error as Error).message}`);
  }
}

function refuseValuesThatAreNotNumbers(values: ArrayLike<number>, attribute: string, file: string): void {
  for (let index = 0; index < values.length; index++) {
    if (!Number.isFinite(values[index])) throw new ModelError(`${file} has a ${attribute} value that is not a number`);
  }
}

function worldPositions(accessor: Accessor, matrix: ArrayLike<number>): Float64Array {
  const count = accessor.getCount();
  const positions = new Float64Array(count * 3);
  const element: number[] = [0, 0, 0];
  const m = (index: number) => matrix[index] ?? 0;
  for (let vertex = 0; vertex < count; vertex++) {
    accessor.getElement(vertex, element);
    const [x = 0, y = 0, z = 0] = element;
    positions[vertex * 3] = m(0) * x + m(4) * y + m(8) * z + m(12);
    positions[vertex * 3 + 1] = m(1) * x + m(5) * y + m(9) * z + m(13);
    positions[vertex * 3 + 2] = m(2) * x + m(6) * y + m(10) * z + m(14);
  }
  return positions;
}

function elements(accessor: Accessor, width: number): Float32Array {
  const count = accessor.getCount();
  const values = new Float32Array(count * width);
  const element: number[] = [];
  for (let vertex = 0; vertex < count; vertex++) {
    accessor.getElement(vertex, element);
    for (let component = 0; component < width; component++)
      values[vertex * width + component] = element[component] ?? 0;
  }
  return values;
}

function triangleIndices(primitive: GltfPrimitive, vertices: number, file: string): Uint32Array {
  const indices = primitive.getIndices();
  const count = indices ? indices.getCount() : vertices;
  const triangles = new Uint32Array(count - (count % 3));
  for (let corner = 0; corner < triangles.length; corner++) {
    const vertex = indices ? indices.getScalar(corner) : corner;
    if (vertex >= vertices)
      throw new ModelError(`${file} indexes vertex ${vertex} of a primitive that has ${vertices}`);
    triangles[corner] = vertex;
  }
  return triangles;
}

function countUnweighted(primitive: GltfPrimitive): number {
  const weights = primitive.getAttribute("WEIGHTS_0");
  if (!weights) return 0;
  const element: number[] = [];
  let unweighted = 0;
  for (let vertex = 0; vertex < weights.getCount(); vertex++) {
    weights.getElement(vertex, element);
    if (!(element.reduce((sum, weight) => sum + weight, 0) > 0)) unweighted += 1;
  }
  return unweighted;
}

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

export async function loadModel(file: string): Promise<Model> {
  const document = await readDocument(file);
  const root = document.getRoot();
  const materialIndex = new Map(root.listMaterials().map((material, index) => [material, index]));
  const usedMaterials = new Set<number>();
  const images = new Map<Texture, EmbeddedImage>();
  const model: Model = { file, primitives: [], meshNodes: 0, materials: 0, skippedPrimitives: 0, baseColourImages: [] };

  for (const node of root.listNodes()) {
    const mesh = node.getMesh();
    if (!mesh) continue;
    model.meshNodes += 1;
    const skinned = node.getSkin() !== null;
    const matrix = skinned ? IDENTITY : node.getWorldMatrix();
    for (const primitive of mesh.listPrimitives()) {
      const position = primitive.getAttribute("POSITION");
      if (primitive.getMode() !== TRIANGLES_MODE || !position) {
        model.skippedPrimitives += 1;
        continue;
      }
      const material = primitive.getMaterial();
      const index = material ? (materialIndex.get(material) ?? NO_MATERIAL) : NO_MATERIAL;
      usedMaterials.add(index);
      const texture = material?.getBaseColorTexture();
      const bytes = texture?.getImage();
      if (texture && bytes) {
        images.set(texture, {
          name: texture.getName() || texture.getURI() || `image ${images.size}`,
          mimeType: texture.getMimeType(),
          bytes,
        });
      }
      const uv = primitive.getAttribute("TEXCOORD_0");
      const positions = worldPositions(position, matrix);
      const uvs = uv ? elements(uv, 2) : null;
      refuseValuesThatAreNotNumbers(positions, "POSITION", file);
      if (uvs) refuseValuesThatAreNotNumbers(uvs, "TEXCOORD_0", file);
      model.primitives.push({
        node: node.getName() || mesh.getName(),
        material: index,
        positions,
        triangles: triangleIndices(primitive, position.getCount(), file),
        uvs,
        skinned: primitive.getAttribute("JOINTS_0") !== null && primitive.getAttribute("WEIGHTS_0") !== null,
        unweightedVertices: countUnweighted(primitive),
      });
    }
  }
  model.materials = usedMaterials.size;
  model.baseColourImages = [...images.values()];
  return model;
}

export function triangleCount(model: Model): number {
  return model.primitives.reduce((sum, primitive) => sum + primitive.triangles.length / 3, 0);
}
