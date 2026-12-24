import { DEFAULT_MAX_COST, finalBatch, listedSources, pickedPreviews, publishedCommit } from "./final.ts";
import { readFinalList } from "./final-list.ts";
import { type ProjectConfig, readProject } from "./project/index.ts";
import { forecastBatch, type StartForecast } from "./estimate.ts";
import { heldForRelease } from "./runner/hold.ts";
import { addToQueue, queueableBatch } from "./runner/queue.ts";

export type FinalOptions = {
  project?: string | ProjectConfig | undefined;
  list?: string | undefined;
  asset?: string[] | undefined;
  gpu?: string | undefined;
  "any-gpu"?: boolean | undefined;
  "max-price"?: string | undefined;
  "max-cost"?: string | undefined;
  revision?: string | undefined;
  hold?: boolean | undefined;
  "as-written"?: boolean | undefined;
};

export async function queueFinalImages(
  store: string,
  options: FinalOptions,
  agentTask: string | undefined,
  refuse: (message: string) => never,
): Promise<{ added: string; assets: string[] } & StartForecast> {
  if (!options.project) return refuse("final queue needs --project FILE");
  const maxCost = Number(options["max-cost"] ?? DEFAULT_MAX_COST);
  if (!(maxCost > 0 && Number.isFinite(maxCost))) return refuse("--max-cost takes a number of USD above 0");
  const maxPrice = options["max-price"] === undefined ? undefined : Number(options["max-price"]);
  if (maxPrice !== undefined && !(maxPrice > 0 && Number.isFinite(maxPrice)))
    return refuse("--max-price takes a number of USD per hour above 0");
  if (options.gpu !== undefined && options["any-gpu"]) return refuse("final queue takes --gpu or --any-gpu, not both");
  if (options.list !== undefined && options.asset) return refuse("final queue takes --list or --asset, not both");
  const listed = options.list === undefined ? undefined : await readFinalList(store, options.list);
  const batch = finalBatch(store, {
    project: typeof options.project === "string" ? readProject(options.project) : options.project,
    sources: listed ? listedSources(listed.images) : pickedPreviews(store, options.asset ?? []),
    revision: options.revision ?? publishedCommit(),
    maxCost,
    asWritten: options["as-written"] ?? false,
    ...(options.gpu === undefined ? {} : { gpu: options.gpu }),
    anyGpu: options["any-gpu"] ?? false,
    ...(maxPrice === undefined ? {} : { maxPrice }),
  });
  const forecast = options.hold ? {} : forecastBatch(store, batch, agentTask);
  queueableBatch(store, batch);
  listed?.keepPictures();
  const entry = addToQueue(store, batch, "the final images", options.hold ? heldForRelease() : undefined);
  return { added: entry.batch.name, assets: entry.batch.assets.map(({ id }) => id), ...forecast };
}
