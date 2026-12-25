import { DEFAULT_RESOLUTION, DEFAULT_TRIANGLES, denseBatch, projectedCost } from "./dense.ts";
import { readDenseList } from "./dense-list.ts";
import { forecastStart, type StartForecast } from "./estimate.ts";
import { DEFAULT_MAX_COST, publishedCommit } from "./final.ts";
import { readProject } from "./project/index.ts";
import { addToQueue, queueableBatch } from "./runner/queue.ts";
import { DENSE_MODEL_NAMES, DENSE_RESOLUTIONS, type DenseModel, MOST_TRIANGLES } from "./workers/dense/schema.ts";

export type DenseOptions = {
  project?: string | undefined;
  list?: string | undefined;
  gpu?: string | undefined;
  "max-cost"?: string | undefined;
  revision?: string | undefined;
  seeds?: string | undefined;
  models?: string | undefined;
  resolution?: string | undefined;
  triangles?: string | undefined;
  hold?: boolean | undefined;
};

const WHOLE_NUMBER = /^\d+$/;

function seedsOf(asked: string): number[] | undefined {
  const texts = asked.split(",");
  const seeds = texts.map(Number);
  const usable = texts.every((text) => WHOLE_NUMBER.test(text)) && seeds.every(Number.isSafeInteger);
  return usable && new Set(seeds).size === seeds.length ? seeds : undefined;
}

function modelsOf(asked: string): DenseModel[] | undefined {
  const names = asked.split(",");
  const models = DENSE_MODEL_NAMES.filter((model) => names.includes(model));
  return models.length === names.length ? models : undefined;
}

export async function queueDenseShapes(
  store: string,
  options: DenseOptions,
  agentTask: string | undefined,
  refuse: (message: string) => never,
): Promise<{ added: string; assets: string[] } & StartForecast> {
  if (!options.project) return refuse("dense queue needs --project FILE");
  if (!options.list) return refuse("dense queue needs --list FILE");
  const maxCost = Number(options["max-cost"] ?? DEFAULT_MAX_COST);
  if (!(maxCost > 0 && Number.isFinite(maxCost))) return refuse("--max-cost takes a number of USD above 0");
  const seeds = seedsOf(options.seeds ?? "1");
  if (!seeds) return refuse("--seeds takes whole numbers with commas between them, each once");
  const models = modelsOf(options.models ?? DENSE_MODEL_NAMES.join(","));
  if (!models) return refuse(`--models takes trellis-2 or ${DENSE_MODEL_NAMES.join(",")}, each once`);
  if (!models.includes("trellis-2"))
    return refuse("--models: direct3d-v3 needs the coarse mesh of trellis-2, so name both or trellis-2 alone");
  const resolution = DENSE_RESOLUTIONS.find((each) => String(each) === (options.resolution ?? `${DEFAULT_RESOLUTION}`));
  if (!resolution) return refuse(`--resolution takes ${DENSE_RESOLUTIONS.join(" or ")}`);
  const triangles = Number(options.triangles ?? DEFAULT_TRIANGLES);
  if (!(Number.isInteger(triangles) && triangles > 0 && triangles <= MOST_TRIANGLES))
    return refuse(`--triangles takes a whole number from 1 to ${MOST_TRIANGLES}`);
  const { pictures, keepPictures } = await readDenseList(store, options.list);
  const project = readProject(options.project);
  const batch = denseBatch(store, {
    project: project.name,
    leaveFullMesh: project.dense?.leave_full_mesh ?? false,
    pictures,
    seeds,
    models,
    resolution,
    triangles,
    maxCost,
    revision: options.revision ?? publishedCommit(),
    ...(options.gpu === undefined ? {} : { gpu: options.gpu }),
  });
  const forecast = options.hold
    ? {}
    : forecastStart(store, batch.stages, batch.assets.length, agentTask, projectedCost(batch));
  queueableBatch(store, batch);
  keepPictures();
  const entry = addToQueue(
    store,
    batch,
    "the dense shapes",
    options.hold ? { reason: "it rents a GPU: a person releases it", at: new Date().toISOString() } : undefined,
  );
  return { added: entry.batch.name, assets: entry.batch.assets.map(({ id }) => id), ...forecast };
}
