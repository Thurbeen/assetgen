import type * as Three from "three";

export type Surface = "texture" | "colours" | "plain" | "mesh";
export type Look = { surface: Surface; triangleLines: boolean; backFaces: boolean; bones: boolean };

type ThreeModule = typeof Three;
type Painted = Three.MeshStandardMaterial;

export type Part = { name: string; triangles: number; hidden: boolean };
export type PixelSize = { width: number; height: number };
export type ModelFile = {
  bytes: number;
  clips: string[];
  unreadTextures: number;
  materialInFile(material: Three.Material): number | undefined;
};
export type ModelFacts = {
  triangles: number;
  vertices: number;
  meshes: number;
  materials: number;
  textures: PixelSize[];
  unreadTextures: number;
  bones: number;
  clips: string[];
  size: { width: number; height: number; depth: number };
  bytes: number;
  isTextured: boolean;
  hasColours: boolean;
  hidesBackFaces: boolean;
};

const PLAIN_COLOUR = 0xb9b6b0;
const LINE_COLOUR = 0x101114;
const LINE_ALONE_COLOUR = 0xe8e4dc;
const SHOWN_LAYER = 0;
const HIDDEN_LAYER = 1;

const listOf = <Item>(items: Item | Item[]) => (Array.isArray(items) ? items : [items]);

const isMesh = (node: Three.Object3D): node is Three.Mesh => (node as Three.Mesh).isMesh;
const isSkinned = (mesh: Three.Mesh): mesh is Three.SkinnedMesh => (mesh as Three.SkinnedMesh).isSkinnedMesh;

const isInstanced = (mesh: Three.Mesh): mesh is Three.InstancedMesh => (mesh as Three.InstancedMesh).isInstancedMesh;

const copiesOf = (mesh: Three.Mesh) => (isInstanced(mesh) ? mesh.count : 1);
const trianglesOf = (mesh: Three.Mesh) =>
  (copiesOf(mesh) * (mesh.geometry.index ?? mesh.geometry.getAttribute("position")).count) / 3;

function verticesOf(mesh: Three.Mesh): number {
  const { index } = mesh.geometry;
  const stored = mesh.geometry.getAttribute("position").count;
  if (!index) return copiesOf(mesh) * stored;
  const isDrawn = new Uint8Array(stored);
  for (let corner = 0; corner < index.count; corner += 1) isDrawn[index.getX(corner)] = 1;
  return copiesOf(mesh) * isDrawn.reduce((sum, drawn) => sum + drawn, 0);
}

function texturesOf(three: ThreeModule, materials: Three.Material[]): PixelSize[] {
  const used = materials.flatMap((material) =>
    Object.values(material).filter((value): value is Three.Texture => value instanceof three.Texture),
  );
  return [...new Set(used.map(({ source }) => source))]
    .map(({ data }) => data as PixelSize)
    .toSorted((a, b) => b.width * b.height - a.width * a.height);
}

export function readModel(three: ThreeModule, root: Three.Object3D, file: ModelFile) {
  const meshes: Three.Mesh[] = [];
  root.traverse((node) => {
    if (isMesh(node)) meshes.push(node);
  });
  const materials = [...new Set(meshes.flatMap(({ material }) => listOf(material)))] as Painted[];
  const inFile = materials.flatMap((material) => file.materialInFile(material) ?? []);
  const bounds = new three.Box3().setFromObject(root, true);
  const { x: width, y: height, z: depth } = bounds.getSize(new three.Vector3());
  const facts: ModelFacts = {
    triangles: meshes.reduce((sum, mesh) => sum + trianglesOf(mesh), 0),
    vertices: meshes.reduce((sum, mesh) => sum + verticesOf(mesh), 0),
    meshes: meshes.reduce((sum, mesh) => sum + copiesOf(mesh), 0),
    materials: new Set(inFile).size,
    textures: texturesOf(three, materials),
    unreadTextures: file.unreadTextures,
    bones: new Set(meshes.flatMap((mesh) => (isSkinned(mesh) ? mesh.skeleton.bones : []))).size,
    clips: file.clips,
    size: { width, height, depth },
    bytes: file.bytes,
    isTextured: materials.some(({ map }) => map),
    hasColours: materials.some(({ color, vertexColors }) => vertexColors || (color && color.getHex() !== 0xffffff)),
    hidesBackFaces: materials.some(({ side }) => side === 0),
  };
  return { meshes, facts, bounds };
}

export function shownSurface({ surface }: Pick<Look, "surface">, { isTextured, hasColours }: ModelFacts): Surface {
  if (surface === "plain" || surface === "mesh") return surface;
  if (surface === "texture" && isTextured) return "texture";
  if (hasColours) return "colours";
  return isTextured ? "texture" : "plain";
}

export function dressModel(three: ThreeModule, root: Three.Object3D, meshes: Three.Mesh[], facts: ModelFacts) {
  for (const mesh of meshes) if (isSkinned(mesh)) mesh.frustumCulled = false;
  const originals = new Map(meshes.map((mesh) => [mesh, mesh.material]));
  const sides = new Map(meshes.flatMap(({ material }) => listOf(material).map((each) => [each, each.side] as const)));
  const plainOf = (side: Three.Side) =>
    new three.MeshStandardMaterial({ color: PLAIN_COLOUR, roughness: 0.85, metalness: 0, side });
  const plain = { oneSided: plainOf(three.FrontSide), twoSided: plainOf(three.DoubleSide) };
  const lines = new three.MeshBasicMaterial({
    color: LINE_COLOUR,
    wireframe: true,
    transparent: true,
    opacity: 0.55,
  });
  const linesAlone = new three.MeshBasicMaterial({ color: LINE_ALONE_COLOUR, wireframe: true });
  const flat = new Map<Three.Material, Painted>();
  const overlays = new Map<Three.Mesh, Three.Mesh>();
  const skeleton = facts.bones ? new three.SkeletonHelper(root) : undefined;

  if (skeleton) skeleton.frustumCulled = false;

  const flatOf = (material: Three.Material) => {
    const known = flat.get(material);
    if (known) return known;
    const { color, vertexColors, roughness = 1, metalness = 0 } = material as Painted;
    const made = new three.MeshStandardMaterial({ color, vertexColors, roughness, metalness });
    flat.set(material, made);
    return made;
  };

  const behindLines = <Worn extends Three.Material>(worn: Worn): Worn =>
    Object.assign(worn, { polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });

  const surfaceOf = (material: Three.Material, surface: Surface, backFaces: boolean) => {
    const side = backFaces ? three.DoubleSide : (sides.get(material) ?? three.FrontSide);
    if (surface === "plain") return behindLines(side === three.DoubleSide ? plain.twoSided : plain.oneSided);
    const worn = behindLines(surface === "texture" ? material : flatOf(material));
    if (worn.side !== side) {
      worn.side = side;
      worn.needsUpdate = true;
    }
    return worn;
  };

  const skinnedLines = (mesh: Three.SkinnedMesh) => {
    const overlay = new three.SkinnedMesh(mesh.geometry, lines);
    overlay.bind(mesh.skeleton, mesh.bindMatrix);
    overlay.frustumCulled = false;
    return overlay;
  };

  const instancedLines = (mesh: Three.InstancedMesh) => {
    const overlay = new three.InstancedMesh(mesh.geometry, lines, mesh.count);
    overlay.instanceMatrix = mesh.instanceMatrix;
    return overlay;
  };

  const linesOf = (mesh: Three.Mesh) => {
    if (isSkinned(mesh)) return skinnedLines(mesh);
    return isInstanced(mesh) ? instancedLines(mesh) : new three.Mesh(mesh.geometry, lines);
  };

  const overlayOf = (mesh: Three.Mesh) => {
    const known = overlays.get(mesh);
    if (known) return known;
    const overlay = linesOf(mesh);
    overlay.morphTargetInfluences = mesh.morphTargetInfluences;
    overlay.renderOrder = 1;
    mesh.add(overlay);
    overlays.set(mesh, overlay);
    return overlay;
  };

  const apply = (look: Look, hidden: ReadonlySet<number>) => {
    const surface = shownSurface(look, facts);
    const hasLinesOver = look.triangleLines && surface !== "mesh";
    meshes.forEach((mesh, index) => {
      const original = originals.get(mesh) ?? mesh.material;
      const worn = listOf(original).map((material) =>
        surface === "mesh" ? linesAlone : surfaceOf(material, surface, look.backFaces),
      );
      mesh.material = Array.isArray(original) ? worn : (worn[0] ?? linesAlone);
      const layer = hidden.has(index) ? HIDDEN_LAYER : SHOWN_LAYER;
      mesh.layers.set(layer);
      const overlay = hasLinesOver ? overlayOf(mesh) : overlays.get(mesh);
      overlay?.layers.set(hasLinesOver ? layer : HIDDEN_LAYER);
    });
    if (skeleton) skeleton.visible = look.bones;
  };

  const parts = (hidden: ReadonlySet<number>): Part[] =>
    meshes.map((mesh, index) => ({
      name: mesh.name || `part ${index + 1}`,
      triangles: trianglesOf(mesh),
      hidden: hidden.has(index),
    }));

  const dispose = () => {
    for (const [mesh, material] of originals) mesh.material = material;
    for (const material of [plain.oneSided, plain.twoSided, lines, linesAlone, ...flat.values()]) material.dispose();
    skeleton?.dispose();
  };

  return { apply, parts, skeleton, dispose };
}
