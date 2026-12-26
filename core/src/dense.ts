import { parseBatch } from "./documents.ts";
import { DEFAULT_GPU, DEFAULT_MAX_COST } from "./final.ts";
import { DIRECT3D_V3, type ModelPin, TRELLIS_2 } from "./models.ts";
import { projectedSeconds } from "./rental/budget.ts";
import { costOfSeconds } from "./rental/ledger.ts";
import type { RentalSpec } from "./rental/schema.ts";
import { own } from "./runner/files.ts";
import { nextBatchName, Refusal } from "./runner/queue.ts";
import type { Batch } from "./runner/schema.ts";
import type { DenseModel, DenseParams } from "./workers/dense/schema.ts";
import type { ListedPicture } from "./dense-list.ts";

const WORKER = "dense";
const PORT = 8188;
const SOURCE = "https://github.com/Thurbeen/thurcast";
const COMMIT = /^[0-9a-f]{40}$/;
const COARSE_FILE = "coarse.glb";

export const DEFAULT_RESOLUTION = 1536;
export const DEFAULT_TRIANGLES = 200_000;

const LISTED_PRICES: Record<string, number> = {
  "NVIDIA A40": 0.59,
  "NVIDIA RTX A6000": 0.69,
  "NVIDIA L40S": 1.09,
  "NVIDIA A100-SXM4-80GB": 2.19,
};

const WORKER_IMAGE_DIGEST = "sha256:35e37aa267c069ff269aa81e984358451c73b6f092756d8441dabe9066f940a1";
const WORKER_IMAGE = `ghcr.io/astral-sh/uv:0.14.0-python3.13-trixie@${WORKER_IMAGE_DIGEST}`;

const STARTUP_SECONDS = 900;
const LONGEST_MEASURED_JOB_SECONDS = 557;
const LONGEST_JOB_SECONDS = Math.ceil((2 * LONGEST_MEASURED_JOB_SECONDS) / 100) * 100;
const DRAW_SECONDS_PER_JOB = 300;
const LARGEST_OUTPUT_MB_PER_JOB = 400;
const SLOWEST_MB_PER_SECOND_HOME = 8;
const SECONDS_PER_JOB = DRAW_SECONDS_PER_JOB + LARGEST_OUTPUT_MB_PER_JOB / SLOWEST_MB_PER_SECOND_HOME;

const pinned = ({ repository, revision, licence }: ModelPin) => ({ repository, revision, licence });

export const DENSE_MODELS: Record<DenseModel, Pick<DenseParams, "repository" | "revision" | "licence">> = {
  "trellis-2": pinned(TRELLIS_2),
  "direct3d-v3": pinned(DIRECT3D_V3),
};

export type Shape = Pick<DenseParams, "resolution" | "triangles">;

export type DenseRequest = Shape & {
  project: string;
  pictures: ListedPicture[];
  seeds: number[];
  models: readonly DenseModel[];
  revision: string;
  gpu?: string;
  leaveFullMesh?: boolean;
  maxCost?: number;
};

export const denseStage = (model: DenseModel, seed: number): string => `${model}-seed-${seed}`;

const workerCommand = (revision: string) =>
  [
    "git init -q /thurcast",
    "cd /thurcast",
    `git fetch -q --depth 1 ${SOURCE} ${revision}`,
    "git checkout -q FETCH_HEAD",
    "cd workers/dense",
    `exec uv run --locked --no-dev --group comfyui worker.py --host 0.0.0.0 --port ${PORT} --jobs-dir /jobs`,
  ].join(" && ");

function denseRental({ revision, gpu = DEFAULT_GPU, maxCost = DEFAULT_MAX_COST }: DenseRequest): RentalSpec {
  if (!COMMIT.test(revision)) throw new Refusal(`${revision} is not a full commit of thurcast`);
  const price = own(LISTED_PRICES, gpu);
  return {
    image: WORKER_IMAGE,
    gpu_type: gpu,
    port: PORT,
    startup_seconds: STARTUP_SECONDS,
    seconds_per_job: SECONDS_PER_JOB,
    max_job_seconds: LONGEST_JOB_SECONDS,
    ...(price === undefined ? {} : { price_per_hour: price }),
    max_cost: maxCost,
    command: ["bash", "-c", workerCommand(revision)],
    min_ram_gb: 48,
    min_cuda: "13.0",
    disk_gb: 100,
    cloud: "SECURE",
  };
}

function stagesOf(seed: number, { resolution, triangles, models, leaveFullMesh }: DenseRequest): Batch["stages"] {
  const params = (model: DenseModel): DenseParams => ({
    model,
    ...DENSE_MODELS[model],
    seed,
    resolution,
    triangles,
    ...(leaveFullMesh ? { leave_full_mesh: true } : {}),
  });
  const coarse = denseStage("trellis-2", seed);
  const rented = { worker: WORKER, gate: "checks", placement: "rented" } as const;
  const first = { ...rented, stage: coarse, needs: [], params: params("trellis-2") };
  if (!models.includes("direct3d-v3")) return [first];
  return [
    first,
    {
      ...rented,
      stage: denseStage("direct3d-v3", seed),
      needs: [coarse],
      takes: { [coarse]: [COARSE_FILE] },
      params: params("direct3d-v3"),
    },
  ];
}

export function projectedCost({ workers, stages, assets }: Batch): number {
  const rental = workers[WORKER]?.rental;
  if (rental?.price_per_hour === undefined) return rental?.max_cost ?? 0;
  return costOfSeconds(rental.price_per_hour, projectedSeconds(rental, stages.length * assets.length));
}

export function denseBatch(store: string, request: DenseRequest): Batch {
  const name = nextBatchName(store, "dense");
  const stages = request.seeds.flatMap((seed) => stagesOf(seed, request));
  return parseBatch(
    {
      version: 2,
      name,
      project: request.project,
      round: name,
      workers: {
        [WORKER]: {
          transport: { kind: "http", url: `http://127.0.0.1:${PORT}` },
          tool: { name: "dense", version: "1.0.0" },
          image: WORKER_IMAGE_DIGEST,
          variants: { default: { min_vram_mib: 24_000 } },
          rental: denseRental(request),
        },
      },
      stages,
      assets: request.pictures.map(({ id, kind, input, pin, longestSeconds }) => ({
        id,
        kind,
        params: {},
        inputs: Object.fromEntries(stages.map(({ stage }) => [stage, { [input]: pin }])),
        ...(longestSeconds === undefined ? {} : { longest_seconds: longestSeconds }),
      })),
    },
    "the dense shapes",
  );
}
