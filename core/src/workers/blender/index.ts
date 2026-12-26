import { statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { envVar } from "../../compat.ts";
import { bodyOf, kindOf } from "../../project/rules.ts";
import type { ProjectConfig } from "../../project/schema.ts";
import type { Batch, Gate, Worker } from "../../runner/schema.ts";

export const BLENDER_VERSION = "5.3.1";
export const BLENDER_TOOL = "blender";
export const BLENDER_WORKER_SCRIPT = join(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "..",
  "workers",
  "blender",
  "worker.py",
);

const DRAW_ON_THE_CPU = [
  "/usr/bin/env",
  "LIBGL_ALWAYS_SOFTWARE=1",
  "__GLX_VENDOR_LIBRARY_NAME=mesa",
  "__EGL_VENDOR_LIBRARY_FILENAMES=/usr/share/glvnd/egl_vendor.d/50_mesa.json",
];

export const STAGE_OF_OPERATION = {
  model: "model",
  render: "review",
  still: "still",
  unwrap: "uvs",
  intersections: "intersections",
  bake: "bake",
  rig: "rig",
} as const;
export type BlenderOperation = keyof typeof STAGE_OF_OPERATION;

export function findBlender(env: NodeJS.ProcessEnv = process.env): string {
  const named = envVar(env, "BLENDER");
  if (named) return named;
  const found = (env.PATH ?? "")
    .split(delimiter)
    .map((folder) => join(folder, "blender"))
    .find((path) => statSync(path, { throwIfNoEntry: false })?.isFile());
  if (!found)
    throw new Error(
      `blender is not on the PATH: install Blender ${BLENDER_VERSION} or set THURCAST_BLENDER to its binary`,
    );
  return found;
}

const blenderArgv = (blender: string) => [
  ...DRAW_ON_THE_CPU,
  blender,
  "--background",
  "--factory-startup",
  "--gpu-backend",
  "opengl",
  "--debug-gpu-backend-no-fallback",
  "--offline-mode",
  "--python-exit-code",
  "1",
  "--python",
  BLENDER_WORKER_SCRIPT,
  "--",
];

export function blenderWorker(blender: string = findBlender()): Worker {
  return {
    transport: { kind: "subprocess", argv: blenderArgv(blender) },
    tool: { name: BLENDER_TOOL, version: BLENDER_VERSION },
    image: null,
    variants: { default: { min_vram_mib: 0 } },
  };
}

type BlenderStageOptions = { worker?: string; needs?: string[]; params?: Record<string, unknown>; gate?: Gate };

export function blenderStage(
  operation: BlenderOperation,
  { worker = BLENDER_TOOL, needs = [], params = {}, gate = "checks" }: BlenderStageOptions = {},
): Batch["stages"][number] {
  return {
    stage: STAGE_OF_OPERATION[operation],
    worker,
    needs,
    params: { ...params, operation },
    gate,
    placement: "local",
  };
}

export const BAKE_WORKER = "bake";
export const BAKE_STAGE_SCRIPT = join(import.meta.dirname, "bake-stage.ts");

export function bakeWorker(blender: string = findBlender()): Worker {
  return {
    ...blenderWorker(blender),
    transport: { kind: "subprocess", argv: [process.execPath, BAKE_STAGE_SCRIPT, ...blenderArgv(blender)] },
  };
}

export type BakeParams = {
  high: string;
  low: string;
  size?: number;
  margin_pixels?: number;
  cage_extrusion?: number;
  palette?: string[];
  texture_checks?: Record<string, number>;
};

export function bakeStage(
  params: BakeParams,
  { worker = BAKE_WORKER, needs = [params.high, params.low].map((input) => input.split("/")[0] ?? input) } = {},
): Batch["stages"][number] {
  return blenderStage("bake", { worker, needs, params });
}

export type RigParams = { body: "humanoid" | "rider"; pose: "A" | "T" };

export function rigParams(project: ProjectConfig, asset: { id: string; kind: string }): RigParams {
  if (!kindOf(project, asset.kind).animated)
    throw new Error(`${asset.id} is not animated: its kind ${asset.kind} gets no skeleton`);
  const body = bodyOf(project, asset);
  if (body !== "humanoid" && body !== "rider")
    throw new Error(
      `${asset.id} is a ${body}: the rig stage rigs humanoids and riders; a creature needs a skeleton of its own (docs/rig.md)`,
    );
  return { body, pose: project.pose.humanoid };
}

export function rigStage(params: RigParams, { needs = ["bake"] }: { needs?: string[] } = {}): Batch["stages"][number] {
  return blenderStage("rig", { needs, params });
}
