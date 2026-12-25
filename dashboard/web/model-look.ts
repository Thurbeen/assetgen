import type * as Three from "three";

export type Surface = "texture" | "colours" | "plain";
export type Triangles = "off" | "over" | "only";
export type Look = { surface: Surface; triangles: Triangles; backFaces: boolean; bones: boolean };

type ThreeModule = typeof Three;
type Painted = Three.MeshStandardMaterial;

export type Part = { name: string; triangles: number; hidden: boolean };
export type ModelFacts = {
  triangles: number;
  meshes: number;
  materials: number;
  texture?: { width: number; height: number };
  bones: number;
  clips: string[];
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

const trianglesOf = ({ geometry }: Three.Mesh) => (geometry.index ?? geometry.getAttribute("position")).count / 3;

export function readModel(root: Three.Object3D, clips: string[]) {
  const meshes: Three.Mesh[] = [];
  root.traverse((node) => {
    if (isMesh(node)) meshes.push(node);
  });
  const materials = [...new Set(meshes.flatMap(({ material }) => listOf(material)))] as Painted[];
  const maps = materials.flatMap(({ map }) => (map ? [map.image as { width: number; height: number }] : []));
  const largest = maps.toSorted((a, b) => b.width * b.height - a.width * a.height)[0];
  const facts: ModelFacts = {
    triangles: meshes.reduce((sum, mesh) => sum + trianglesOf(mesh), 0),
    meshes: meshes.length,
    materials: materials.length,
    ...(largest ? { texture: { width: largest.width, height: largest.height } } : {}),
    bones: new Set(meshes.flatMap((mesh) => (isSkinned(mesh) ? mesh.skeleton.bones : []))).size,
    clips,
    hasColours: materials.some(({ color, vertexColors }) => vertexColors || (color && color.getHex() !== 0xffffff)),
    hidesBackFaces: materials.some(({ side }) => side === 0),
  };
  return { meshes, facts };
}

export function shownSurface({ surface }: Pick<Look, "surface">, { texture, hasColours }: ModelFacts): Surface {
  if (surface === "plain") return "plain";
  if (surface === "texture" && texture) return "texture";
  if (hasColours) return "colours";
  return texture ? "texture" : "plain";
}

export function dressModel(three: ThreeModule, root: Three.Object3D, meshes: Three.Mesh[], facts: ModelFacts) {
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
    return overlay;
  };

  const overlayOf = (mesh: Three.Mesh) => {
    const known = overlays.get(mesh);
    if (known) return known;
    const overlay = isSkinned(mesh) ? skinnedLines(mesh) : new three.Mesh(mesh.geometry, lines);
    overlay.morphTargetInfluences = mesh.morphTargetInfluences;
    overlay.renderOrder = 1;
    mesh.add(overlay);
    overlays.set(mesh, overlay);
    return overlay;
  };

  const apply = (look: Look, hidden: ReadonlySet<number>) => {
    const surface = shownSurface(look, facts);
    meshes.forEach((mesh, index) => {
      const original = originals.get(mesh) ?? mesh.material;
      const worn = listOf(original).map((material) =>
        look.triangles === "only" ? linesAlone : surfaceOf(material, surface, look.backFaces),
      );
      mesh.material = Array.isArray(original) ? worn : (worn[0] ?? linesAlone);
      const layer = hidden.has(index) ? HIDDEN_LAYER : SHOWN_LAYER;
      mesh.layers.set(layer);
      const overlay = look.triangles === "over" ? overlayOf(mesh) : overlays.get(mesh);
      overlay?.layers.set(look.triangles === "over" ? layer : HIDDEN_LAYER);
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
