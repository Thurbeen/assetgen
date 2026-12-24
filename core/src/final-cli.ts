import { DEFAULT_MAX_COST, finalBatch, listedSources, pickedPreviews, publishedCommit } from "./final.ts";
import { readFinalList } from "./final-list.ts";
import { readProject } from "./project/index.ts";
import { queueBatch, queueForAPerson } from "./runner/local.ts";

export type FinalOptions = {
  project?: string | undefined;
  list?: string | undefined;
  asset?: string[] | undefined;
  gpu?: string | undefined;
  "max-cost"?: string | undefined;
  revision?: string | undefined;
  hold?: boolean | undefined;
};

export function queueFinalImages(
  store: string,
  options: FinalOptions,
  agentTask: string | undefined,
  refuse: (message: string) => never,
): { added: string; assets: string[] } {
  if (!options.project) return refuse("final queue needs --project FILE");
  const maxCost = Number(options["max-cost"] ?? DEFAULT_MAX_COST);
  if (!(maxCost > 0 && Number.isFinite(maxCost))) return refuse("--max-cost takes a number of USD above 0");
  if (options.list !== undefined && options.asset) return refuse("final queue takes --list or --asset, not both");
  const listed = options.list === undefined ? undefined : readFinalList(store, options.list);
  const batch = finalBatch(store, {
    project: readProject(options.project),
    sources: listed ? listedSources(listed.images) : pickedPreviews(store, options.asset ?? []),
    revision: options.revision ?? publishedCommit(),
    maxCost,
    ...(options.gpu === undefined ? {} : { gpu: options.gpu }),
  });
  listed?.keepPictures();
  const source = "the final images";
  const entry = options.hold
    ? queueForAPerson(store, batch, source, "it rents a GPU: a person releases it")
    : queueBatch(store, batch, source, agentTask);
  return { added: entry.batch.name, assets: entry.batch.assets.map(({ id }) => id) };
}
