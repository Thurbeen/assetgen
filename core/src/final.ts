import { execFileSync } from "node:child_process";
import { designFile, pickedBy, PREVIEW_STAGE } from "./designs.ts";
import { parseBatch, type Review } from "./documents.ts";
import { specOf } from "./gate-1.ts";
import { finalPrompt, type ProjectConfig, usualPose } from "./project/index.ts";
import { costOf, readInstances } from "./rental/ledger.ts";
import type { RentalSpec } from "./rental/schema.ts";
import { refusingInWords } from "./references/create.ts";
import { own } from "./runner/files.ts";
import { loadManifest, readReviews } from "./runner/plan.ts";
import { readQueue, Refusal } from "./runner/queue.ts";
import type { Batch } from "./runner/schema.ts";
import { briefOf as previewBriefOf, kleinAssetOf } from "./workers/klein/designs.ts";
import { canvasOf, type KLEIN_VARIANTS, type KleinAsset, kleinWorker } from "./workers/klein/index.ts";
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

const LISTED_PRICES: Record<string, number> = {
  "NVIDIA A40": 0.59,
  "NVIDIA RTX A6000": 0.69,
  "NVIDIA L40S": 1.09,
  "NVIDIA A100-SXM4-80GB": 2.19,
};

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

export type FinalRental = { revision: string; gpu?: string; maxCost?: number };

function finalRental(model: FinalModel, { revision, gpu = DEFAULT_GPU, maxCost = DEFAULT_MAX_COST }: FinalRental) {
  if (!COMMIT.test(revision)) throw new Refusal(`${revision} is not a full commit of thurcast`);
  const price = own(LISTED_PRICES, gpu);
  const spec: RentalSpec = {
    image: WORKER_IMAGE,
    gpu_type: gpu,
    port: PORT,
    startup_seconds: 900,
    seconds_per_job: 300,
    max_job_seconds: 600,
    ...(price === undefined ? {} : { price_per_hour: price }),
    max_cost: maxCost,
    command: ["bash", "-c", workerCommand(revision, model)],
    min_ram_gb: 48,
    min_cuda: "13.0",
    disk_gb: 100,
    cloud: "SECURE",
    env: { HF_HUB_OFFLINE: "0" },
    secrets: { HF_TOKEN: "huggingface" },
  };
  return spec;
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
  return parseBatch(
    {
      version: 2,
      name,
      project: project.name,
      round: name,
      workers: {
        [WORKER]: kleinWorker({ image: WORKER_IMAGE_DIGEST, rental: finalRental(finalModelOf(project), rental) }),
      },
      stages: [{ stage: FINAL_STAGE, worker: WORKER, needs: [], params: {}, gate: "owner", placement: "rented" }],
      assets: refusingInWords(() => sources.map((source) => finalAsset(project, source, asWritten))),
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
