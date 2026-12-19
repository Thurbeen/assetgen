import { join } from "node:path";
import type { Batch, Worker } from "../../runner/schema.ts";

export const QUADWILD_VERSION = "0.0.2";
export const QUADWILD_TOOL = "quadwild-bimdf";
export const QUADWILD_IMAGE = `localhost/assetsmith-quadwild:${QUADWILD_VERSION}`;
export const RETOPO_STAGE = "retopo";

const REPOSITORY = join(import.meta.dirname, "..", "..", "..", "..");
export const RETOPO_STAGE_SCRIPT = join(import.meta.dirname, "stage.ts");
export const QUADWILD_CONTAINER_CLI = join(REPOSITORY, "workers", "quadwild", "retopo.sh");

export function quadwildWorker(cli: string[] = [QUADWILD_CONTAINER_CLI], image: string | null = null): Worker {
  return {
    transport: { kind: "subprocess", argv: [process.execPath, RETOPO_STAGE_SCRIPT, ...cli] },
    tool: { name: QUADWILD_TOOL, version: QUADWILD_VERSION },
    image,
    variants: { default: { min_vram_mib: 0 } },
  };
}

export type RetopoParams = { triangles: number; min_quad_fraction?: number; timeout_seconds?: number };

export function retopoStage(
  params: RetopoParams,
  { worker = QUADWILD_TOOL, needs = ["shape"] }: { worker?: string; needs?: string[] } = {},
): Batch["stages"][number] {
  return { stage: RETOPO_STAGE, worker, needs, params, gate: "checks", placement: "local" };
}
