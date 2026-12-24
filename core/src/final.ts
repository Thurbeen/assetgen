import { execFileSync } from "node:child_process";
import { designFile, pickedBy, PREVIEW_STAGE } from "./designs.ts";
import { parseBatch, type Review } from "./documents.ts";
import { specOf } from "./gate-1.ts";
import { finalPrompt, type ProjectConfig, usualPose } from "./project/index.ts";
import { gpuChoicesOf, projectedSeconds } from "./rental/budget.ts";
import { costOf, costOfSeconds, readInstances } from "./rental/ledger.ts";
import type { RentalSpec } from "./rental/schema.ts";
import { refusingInWords } from "./references/create.ts";
import { loadManifest, readReviews } from "./runner/plan.ts";
import { readQueue, Refusal } from "./runner/queue.ts";
import type { Batch } from "./runner/schema.ts";
import { briefOf as previewBriefOf, kleinAssetOf } from "./workers/klein/designs.ts";
import { canvasOf, KLEIN_VARIANTS, type KleinAsset, kleinWorker } from "./workers/klein/index.ts";
import type { FinalModel, KleinParams } from "./workers/klein/schema.ts";
import type { ListedImage, PinnedPictures } from "./final-list.ts";

export const FINAL_STAGE = "final";
const FINAL_FILE = "final.png";
const WORKER = "final";
const PORT = 8188;
const SOURCE = "https://github.com/Thurbeen/thurcast";
const COMMIT = /^[0-9a-f]{40}$/;

export const DEFAULT_GPU = "NVIDIA A40";
export const DEFAULT_MAX_COST = 2;

type ListedGpu = { gpu_type: string; price_per_hour: number; vram_mib: number };

const LISTED_GPUS: ListedGpu[] = [
  { gpu_type: "NVIDIA A40", price_per_hour: 0.59, vram_mib: 49152 },
  { gpu_type: "NVIDIA RTX A6000", price_per_hour: 0.69, vram_mib: 49152 },
  { gpu_type: "NVIDIA L40", price_per_hour: 0.82, vram_mib: 49152 },
  { gpu_type: "NVIDIA L40S", price_per_hour: 1.09, vram_mib: 49152 },
  { gpu_type: "NVIDIA RTX 6000 Ada Generation", price_per_hour: 1.09, vram_mib: 49152 },
  { gpu_type: "NVIDIA GeForce RTX 5090", price_per_hour: 1.39, vram_mib: 32768 },
  { gpu_type: "NVIDIA A100 80GB PCIe", price_per_hour: 2.09, vram_mib: 81920 },
  { gpu_type: "NVIDIA A100-SXM4-80GB", price_per_hour: 2.19, vram_mib: 81920 },
];

const LARGEST_MEASURED_PIXELS = 1152 * 1120;
const VRAM_MIB_ABOVE_MEASURED = 45000;
const STARTUP_SECONDS = 300;
const SECONDS_PER_IMAGE = 4;
const SECONDS_PER_MEGAPIXEL = 45;
const SECONDS_TO_REWRITE_A_PROMPT = 30;

const WORKER_IMAGE_DIGEST = "sha256:35e37aa267c069ff269aa81e984358451c73b6f092756d8441dabe9066f940a1";
const WORKER_IMAGE = `ghcr.io/astral-sh/uv:0.14.0-python3.13-trixie@${WORKER_IMAGE_DIGEST}`;

export type Licence = { name: string; url: string; duties: string[] };

type FinalModelPin = {
  repo: string;
  revision: string;
  variant: keyof typeof KLEIN_VARIANTS;
  steps: number;
  licence: Licence;
};

export const FINAL_MODELS: Record<FinalModel, FinalModelPin> = {
  "flux-3-image-klein": {
    repo: "black-forest-labs/flux-3-image-klein",
    revision: "3b767ff9b5261d71645e2ec49d87d298d955238d",
    variant: "large",
    steps: 16,
    licence: {
      name: "FLUX Kommunity License v1.0",
      url: "https://huggingface.co/black-forest-labs/flux-3-image-klein/blob/main/LICENSE.md",
      duties: [
        "commercial use only while the user and its affiliates together earn less than US$5,000,000 a year",
        "a person reviews every image before it is shown or shared",
        "say that the image was made with AI where the law requires it",
        "never train a similar model on the images",
      ],
    },
  },
};

const AS_WRITTEN: keyof typeof KLEIN_VARIANTS = "large-as-written";

const DEFAULT_FINAL_MODEL: FinalModel = "flux-3-image-klein";

const finalModelOf = (project: ProjectConfig): FinalModel => project.workflow?.models?.final ?? DEFAULT_FINAL_MODEL;

type Source = {
  asset: KleinAsset;
  previewRound?: string;
  redrawn: PinnedPictures;
  samples: PinnedPictures;
  size?: { width?: number; height?: number };
};

const latestReviewOf = (reviews: Review[], asset: string, stage: string, round?: string) =>
  reviews.findLast(
    (review) => review.asset === asset && review.stage === stage && (round === undefined || review.round === round),
  );

function pickedPreviewOf(store: string, reviews: Review[], asset: string): Source | undefined {
  const review = latestReviewOf(reviews, asset, PREVIEW_STAGE);
  const design = review && pickedBy(review);
  if (!design) return undefined;
  const { round } = review;
  const file = `${PREVIEW_STAGE}/${round}/${designFile(design)}`;
  const sha256 = loadManifest(store, asset)?.rounds[round]?.stages[PREVIEW_STAGE]?.outputs[file];
  if (!sha256 || sha256 !== review.outputs[file]) return undefined;
  const spec = specOf(store, { asset, stage: PREVIEW_STAGE, round });
  if (!spec?.brief) throw new Refusal(`no queued batch draws the designs of ${asset}: its prompt is not known`);
  const described = kleinAssetOf(asset, spec.kind, spec.brief);
  const pictures = Object.entries(spec.inputs?.[PREVIEW_STAGE] ?? {});
  const subjects = described.subject === undefined ? 0 : 1;
  return {
    asset: described,
    previewRound: round,
    redrawn: {
      [`${PREVIEW_STAGE}/${designFile(design)}`]: { file, sha256 },
      ...Object.fromEntries(pictures.slice(0, subjects)),
    },
    samples: Object.fromEntries(pictures.slice(subjects)),
  };
}

export function pickedPreviews(store: string, asked: string[]): Source[] {
  const reviews = readReviews(store);
  const assets = asked.length ? asked : [...new Set(reviews.map((review) => review.asset))];
  const picked = assets.flatMap((asset) => {
    const found = pickedPreviewOf(store, reviews, asset);
    if (!found && asked.length) throw new Refusal(`${asset} has no picked preview: pick a design at gate 1 first`);
    return found ? [found] : [];
  });
  if (picked.length === 0) throw new Refusal("no asset has a picked preview: pick a design at gate 1 first");
  return picked;
}

const DEFAULT_SEED = 1;

export const listedSources = (images: ListedImage[]): Source[] =>
  images.map(({ row, subject, styles }) => ({
    asset: {
      id: row.id,
      kind: row.kind,
      prompt: row.prompt.trim(),
      seed: row.seed ?? DEFAULT_SEED,
      ...(row.pose ? { pose: row.pose } : {}),
    },
    redrawn: subject,
    samples: styles,
    size: {
      ...(row.width === undefined ? {} : { width: row.width }),
      ...(row.height === undefined ? {} : { height: row.height }),
    },
  }));

function finalAsset(project: ProjectConfig, source: Source, asWritten: boolean): Batch["assets"][number] {
  const { asset, previewRound, size } = source;
  if (asset.pose && !usualPose(project, asset))
    throw new Refusal(`${asset.id}: an asset of the kind ${asset.kind} has no pose to choose`);
  const inputs = { ...source.redrawn, ...source.samples };
  const redrawn = Object.keys(source.redrawn).length as 0 | 1 | 2;
  const model = finalModelOf(project);
  const { variant, steps } = FINAL_MODELS[model];
  const params: KleinParams = {
    ...canvasOf(asset, project, "final"),
    ...size,
    model,
    variant: asWritten ? AS_WRITTEN : variant,
    steps,
    seed: asset.seed,
    draws: [
      {
        output: FINAL_FILE,
        prompt: finalPrompt(
          project,
          asset,
          { redrawn, samples: Object.keys(source.samples).length },
          redrawn ? asset.editStyle : asset.style,
        ),
        references: Object.keys(inputs),
      },
    ],
  };
  return {
    id: asset.id,
    kind: asset.kind,
    brief: previewBriefOf(asset),
    ...(previewRound === undefined ? {} : { approved: [{ stage: PREVIEW_STAGE, round: previewRound }] }),
    ...(Object.keys(inputs).length ? { inputs: { [FINAL_STAGE]: inputs } } : {}),
    params: { [FINAL_STAGE]: params },
  };
}

export function publishedCommit(): string {
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", import.meta.dirname, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  try {
    const commit = git("rev-parse", "HEAD").trim();
    if (git("branch", "--remotes", "--contains", commit).trim()) return commit;
  } catch {
    throw new Refusal("the commit of thurcast is not known here: pass --revision with a pushed commit");
  }
  throw new Refusal("this commit of thurcast is on no remote branch: push it, or pass --revision with a pushed commit");
}

const workerCommand = (revision: string, model: FinalModel) =>
  [
    "git init -q /thurcast",
    "cd /thurcast",
    `git fetch -q --depth 1 ${SOURCE} ${revision}`,
    "git checkout -q FETCH_HEAD",
    "cd workers/klein",
    `exec uv run --locked --group inference worker.py --host 0.0.0.0 --port ${PORT} --jobs-dir /jobs --model ${model}`,
  ].join(" && ");

export type FinalRental = {
  revision: string;
  gpu?: string;
  anyGpu?: boolean;
  maxPrice?: number;
  maxCost?: number;
};

const pixelsOf = ({ params }: Batch["assets"][number]) => {
  const { width, height } = params[FINAL_STAGE] as KleinParams;
  return width * height;
};
const largestOf = (assets: Batch["assets"]) => Math.max(...assets.map(pixelsOf));

const vramNeeded = (variant: keyof typeof KLEIN_VARIANTS, assets: Batch["assets"]) =>
  largestOf(assets) <= LARGEST_MEASURED_PIXELS
    ? KLEIN_VARIANTS[variant].min_vram_mib
    : Math.max(VRAM_MIB_ABOVE_MEASURED, KLEIN_VARIANTS[variant].min_vram_mib);

function gpusToAskFor(vramMib: number, { gpu, anyGpu, maxPrice }: FinalRental) {
  if (!anyGpu) {
    const gpu_type = gpu ?? DEFAULT_GPU;
    const listed = LISTED_GPUS.find((each) => each.gpu_type === gpu_type);
    if (listed && listed.vram_mib < vramMib)
      throw new Refusal(`${gpu_type} has ${listed.vram_mib} MiB and the largest image needs ${vramMib} MiB`);
    if (listed && maxPrice !== undefined && listed.price_per_hour > maxPrice)
      throw new Refusal(`${gpu_type} costs $${listed.price_per_hour} per hour, over --max-price ${maxPrice}`);
    return { gpu_type, ...(listed ? { price_per_hour: listed.price_per_hour } : {}) };
  }
  const [first, ...others] = LISTED_GPUS.filter(
    ({ vram_mib, price_per_hour }) => vram_mib >= vramMib && price_per_hour <= (maxPrice ?? Infinity),
  ).map(({ gpu_type, price_per_hour }) => ({ gpu_type, price_per_hour }));
  if (!first) throw new Refusal(`no listed GPU type runs the model for at most $${maxPrice} per hour`);
  const highest = Math.max(first.price_per_hour, ...others.map(({ price_per_hour }) => price_per_hour));
  return {
    ...first,
    ...(others.length ? { fallback_gpus: others } : {}),
    max_price_per_hour: maxPrice ?? highest,
  };
}

const secondsForTheLargest = (assets: Batch["assets"], rewrites: boolean): number =>
  Math.ceil(
    SECONDS_PER_IMAGE +
      (SECONDS_PER_MEGAPIXEL * largestOf(assets)) / 1_000_000 +
      (rewrites ? SECONDS_TO_REWRITE_A_PROMPT : 0),
  );

function finalRental(model: FinalModel, assets: Batch["assets"], asWritten: boolean, asked: FinalRental) {
  const { revision, maxPrice, maxCost = DEFAULT_MAX_COST } = asked;
  if (!COMMIT.test(revision)) throw new Refusal(`${revision} is not a full commit of thurcast`);
  const spec: RentalSpec = {
    image: WORKER_IMAGE,
    ...gpusToAskFor(vramNeeded(asWritten ? AS_WRITTEN : FINAL_MODELS[model].variant, assets), asked),
    ...(maxPrice === undefined ? {} : { max_price_per_hour: maxPrice }),
    port: PORT,
    startup_seconds: STARTUP_SECONDS,
    seconds_per_job: secondsForTheLargest(assets, !asWritten),
    max_job_seconds: 900,
    max_cost: maxCost,
    command: ["bash", "-c", workerCommand(revision, model)],
    min_ram_gb: 48,
    min_cuda: "13.0",
    disk_gb: asWritten ? 60 : 100,
    cloud: "SECURE",
    env: { HF_HUB_OFFLINE: "0" },
    secrets: { HF_TOKEN: "huggingface" },
  };
  return spec;
}

export function dearestCost({ workers, assets }: Batch): number {
  const rental = workers[WORKER]?.rental;
  if (!rental) return 0;
  const dearest = Math.max(...gpuChoicesOf(rental).map(({ price_per_hour }) => price_per_hour ?? 0));
  return costOfSeconds(dearest, projectedSeconds(rental, assets.length));
}

function nextRound(store: string): string {
  const taken = new Set(readQueue(store).map((entry) => entry.batch.name));
  for (let n = 1; ; n += 1) if (!taken.has(`final-${n}`)) return `final-${n}`;
}

export type FinalRequest = FinalRental & {
  project: ProjectConfig;
  sources: Source[];
  asWritten: boolean;
};

export function finalBatch(store: string, { project, sources, asWritten, ...rental }: FinalRequest): Batch {
  const name = nextRound(store);
  const assets = refusingInWords(() => sources.map((source) => finalAsset(project, source, asWritten)));
  return parseBatch(
    {
      version: 2,
      name,
      project: project.name,
      round: name,
      workers: {
        [WORKER]: kleinWorker({
          image: WORKER_IMAGE_DIGEST,
          rental: finalRental(finalModelOf(project), assets, asWritten, rental),
        }),
      },
      stages: [{ stage: FINAL_STAGE, worker: WORKER, needs: [], params: {}, gate: "owner", placement: "rented" }],
      assets,
    },
    "the final images",
  );
}

export type FinalImage = {
  asset: string;
  preview: string | null;
  file: string;
  sha256: string;
  seed: number;
  model_revision: string | null;
  reviewed_by: string | null;
};

export type FinalReport = {
  batch: string;
  images: FinalImage[];
  missing: string[];
  cost: number;
  cost_per_image: number | null;
  licence: Licence;
};

export function finalReport(store: string, name: string): FinalReport {
  const batch = readQueue(store).find((entry) => entry.batch.name === name)?.batch;
  if (!batch?.stages.some(({ stage }) => stage === FINAL_STAGE))
    throw new Refusal(`no batch of final images is named ${name}`);
  const reviews = readReviews(store);
  const drawn = batch.assets.map(({ id, inputs }) => {
    const record = loadManifest(store, id)?.rounds[batch.round]?.stages[FINAL_STAGE];
    const [file, sha256] = Object.entries(record?.outputs ?? {})[0] ?? [];
    if (!record || !file || !sha256) return { missing: id };
    const review = latestReviewOf(reviews, id, FINAL_STAGE, batch.round);
    const preview = Object.values(inputs?.[FINAL_STAGE] ?? {}).find(({ file }) => file.startsWith(`${PREVIEW_STAGE}/`));
    const image: FinalImage = {
      asset: id,
      preview: preview ? `${id}/${preview.file}` : null,
      file: `${id}/${file}`,
      sha256,
      seed: (record.params as KleinParams).seed,
      model_revision: record.provenance.model_revision,
      reviewed_by: review?.decision === "approved" && review.outputs[file] === sha256 ? review.by : null,
    };
    return { image };
  });
  const images = drawn.flatMap(({ image }) => image ?? []);
  const cost = readInstances(store)
    .filter((record) => record.batch === name)
    .reduce((sum, record) => sum + costOf(record, Date.now()), 0);
  const model = batch.assets.map(({ params }) => (params[FINAL_STAGE] as KleinParams).model)[0];
  return {
    batch: name,
    images,
    missing: drawn.flatMap(({ missing }) => missing ?? []),
    cost,
    cost_per_image: images.length ? cost / images.length : null,
    licence: FINAL_MODELS[model as FinalModel].licence,
  };
}

export const finalReportLines = ({ batch, images, missing, cost, cost_per_image, licence }: FinalReport): string[] => [
  ...images.map(
    (image) => `${image.asset}  ${image.file}  seed ${image.seed}  reviewed by ${image.reviewed_by ?? "nobody yet"}`,
  ),
  ...missing.map((asset) => `${asset}  not drawn`),
  `batch ${batch}: $${cost.toFixed(4)}${cost_per_image === null ? "" : `, $${cost_per_image.toFixed(4)} per image`}`,
  `${licence.name} (${licence.url}):`,
  ...licence.duties.map((duty) => `  ${duty}`),
];
