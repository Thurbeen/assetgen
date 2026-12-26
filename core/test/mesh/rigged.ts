import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Document, NodeIO } from "@gltf-transform/core";
import { cube, type Shape, writePng } from "./shapes.ts";

const GREEN = [40, 200, 80, 255] as const;
const RED = [0.8, 0.05, 0.05, 1] as [number, number, number, number];

export const BODY = "body";
export const LAMP = "lamp";
export const CLIP = "nod";

export type Clip = {
  name: string;
  target: "rotation" | "translation";
  times: number[];
  values: number[];
  extras?: Record<string, unknown>;
};
const HALF = Math.SQRT1_2;
const NOD: Clip = { name: CLIP, target: "rotation", times: [0, 1], values: [0, 0, 0, 1, HALF, 0, 0, HALF] };

const [SIN, COS] = [Math.sin(Math.PI / 8), Math.cos(Math.PI / 8)];

export const CLIPS_AT_24_FRAMES: Clip[] = [
  {
    name: "sway",
    target: "rotation",
    times: [0, 0.5, 1],
    values: [0, 0, 0, 1, 0, 0, SIN, COS, 0, 0, 0, 1],
    extras: { loop: true },
  },
  { name: "hop", target: "translation", times: [0, 0.625, 1.25], values: [0, 0, 0, 0, 2, 0, 0, 0, 0] },
  {
    name: "topple",
    target: "rotation",
    times: [0, 0.75],
    values: [0, 0, 0, 1, SIN, 0, 0, COS],
    extras: { loop: false },
  },
];

export async function writeRiggedModel(folder: string, clips: Clip[] = [NOD], name = "rigged"): Promise<string> {
  const document = new Document();
  const buffer = document.createBuffer();
  const scene = document.createScene();
  const vectors = (type: "VEC2" | "VEC3" | "VEC4", values: number[]) =>
    document.createAccessor().setType(type).setArray(new Float32Array(values)).setBuffer(buffer);
  const primitiveOf = ({ positions, triangles, uvs }: Shape, shift: number) =>
    document
      .createPrimitive()
      .setAttribute(
        "POSITION",
        vectors(
          "VEC3",
          positions.flatMap(([x, y, z]) => [x + shift, y, z]),
        ),
      )
      .setAttribute("TEXCOORD_0", vectors("VEC2", (uvs ?? []).flat()))
      .setIndices(
        document.createAccessor().setType("SCALAR").setArray(new Uint16Array(triangles.flat())).setBuffer(buffer),
      );

  const texture = document
    .createTexture("paint")
    .setImage(readFileSync(writePng(folder, "paint", 64, 32, () => [...GREEN])))
    .setMimeType("image/png");
  const bone = document.createNode("bone").addChild(document.createNode("tip").setTranslation([0, 2, 0]));
  const count = cube().positions.length;
  const skinned = primitiveOf(cube(), 0)
    .setMaterial(
      document.createMaterial("painted").setBaseColorTexture(texture).setRoughnessFactor(1).setMetallicFactor(0),
    )
    .setAttribute(
      "JOINTS_0",
      document
        .createAccessor()
        .setType("VEC4")
        .setArray(new Uint8Array(count * 4))
        .setBuffer(buffer),
    )
    .setAttribute("WEIGHTS_0", vectors("VEC4", Array.from({ length: count }, () => [1, 0, 0, 0]).flat()));
  scene
    .addChild(bone)
    .addChild(
      document
        .createNode(BODY)
        .setMesh(document.createMesh(BODY).addPrimitive(skinned))
        .setSkin(bone.listChildren().reduce((skin, tip) => skin.addJoint(tip), document.createSkin().addJoint(bone))),
    )
    .addChild(
      document
        .createNode(LAMP)
        .setMesh(
          document
            .createMesh(LAMP)
            .addPrimitive(
              primitiveOf(cube(), 3).setMaterial(
                document.createMaterial("red").setBaseColorFactor(RED).setRoughnessFactor(1).setMetallicFactor(0),
              ),
            ),
        ),
    );

  for (const { name, target, times, values, extras = {} } of clips) {
    const input = document.createAccessor().setType("SCALAR").setArray(new Float32Array(times)).setBuffer(buffer);
    const sampler = document
      .createAnimationSampler()
      .setInput(input)
      .setOutput(vectors(target === "rotation" ? "VEC4" : "VEC3", values));
    document
      .createAnimation(name)
      .setExtras(extras)
      .addSampler(sampler)
      .addChannel(document.createAnimationChannel().setTargetNode(bone).setTargetPath(target).setSampler(sampler));
  }
  const path = join(folder, `${name}.glb`);
  await new NodeIO().write(path, document);
  return path;
}

export async function writeCubeUsedTwice(folder: string): Promise<string> {
  const document = new Document();
  const buffer = document.createBuffer();
  const { positions, triangles } = cube();
  const mesh = document.createMesh("cube").addPrimitive(
    document
      .createPrimitive()
      .setAttribute(
        "POSITION",
        document.createAccessor().setType("VEC3").setArray(new Float32Array(positions.flat())).setBuffer(buffer),
      )
      .setIndices(
        document.createAccessor().setType("SCALAR").setArray(new Uint16Array(triangles.flat())).setBuffer(buffer),
      ),
  );
  const eighthTurn = Math.PI / 8;
  document
    .createScene()
    .addChild(document.createNode("low").setMesh(mesh))
    .addChild(
      document
        .createNode("high")
        .setMesh(mesh)
        .setTranslation([0, 4, 0])
        .setRotation([0, Math.sin(eighthTurn), 0, Math.cos(eighthTurn)]),
    );
  const path = join(folder, "twice.glb");
  await new NodeIO().write(path, document);
  return path;
}
