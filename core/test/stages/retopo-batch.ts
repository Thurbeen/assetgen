import { join } from "node:path";
import type { Batch } from "../../src/runner/schema.ts";
import { QUADWILD_TOOL, quadwildWorker, retopoStage } from "../../src/workers/quadwild/index.ts";
import { icosphere, icosphereWithAHole, scratchFolder, writeGlb } from "../mesh/shapes.ts";
import { stage } from "../runner/support.ts";

const SOURCE_WORKER = join(import.meta.dirname, "..", "..", "test-blender", "fixture-source-worker.ts");
export const FAKE_QUADWILD = join(import.meta.dirname, "fake-quadwild.ts");
export const DENSE_SUBDIVISIONS = 4;
export const GENERIC_PROFILE_TRIANGLES = 2000;

export async function retopoBatch(name: string, cli: string[], image: string | null = null): Promise<Batch> {
  const folder = scratchFolder();
  const closed = await writeGlb(folder, "orb", [icosphere(DENSE_SUBDIVISIONS)]);
  const holed = await writeGlb(folder, "leaky-orb", [icosphereWithAHole(DENSE_SUBDIVISIONS)]);
  const dense = (file: string) => ({ shape: { files: { "model.glb": file } } });
  return {
    version: 2,
    name,
    project: "Fixture",
    round: "r1",
    workers: {
      source: {
        transport: { kind: "subprocess", argv: [process.execPath, SOURCE_WORKER] },
        tool: { name: "source-fixture", version: "1.0.0" },
        image: null,
        variants: { default: { min_vram_mib: 0 } },
      },
      [QUADWILD_TOOL]: quadwildWorker(cli, image),
    },
    stages: [
      stage("shape", { worker: "source", params: { files: {} } }),
      retopoStage({ triangles: GENERIC_PROFILE_TRIANGLES }),
    ],
    assets: [
      { id: "orb", kind: "prop", params: dense(closed) },
      { id: "leaky-orb", kind: "prop", params: dense(holed) },
    ],
  };
}
