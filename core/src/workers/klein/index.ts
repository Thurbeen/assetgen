import type { RentalSpec } from "../../rental/schema.ts";
import { GATE_2_STAGE } from "../../seeds.ts";
import type { SubjectPose } from "../../schema/references.ts";
import type { Batch, Gate, Placement, Worker } from "../../runner/schema.ts";
import {
  conceptPrompt,
  kindOf,
  type ProjectConfig,
  redrawPrompt,
  redrawnPose,
  type Side,
  sidesOf,
  viewPrompt,
} from "../../project/index.ts";
import { type PinnedFile, type StyleImage, type SubjectImage, styleReferences, withReferenceClauses } from "./style.ts";
import type { Draw, KleinModel, KleinParams, ViewsParams } from "./schema.ts";

export const KLEIN_TOOL = { name: "klein", version: "1.0.0" };
export const KLEIN_VARIANTS = {
  default: { min_vram_mib: 7500 },
  full: { min_vram_mib: 13312 },
  large: { min_vram_mib: 45000 },
  "large-as-written": { min_vram_mib: 45000 },
};
export const KLEIN_URL = "http://127.0.0.1:8188";
export const JOBS_SENT_TOGETHER = 16;

const KLEIN = "klein";
const VIEWS = "views";
const VIEWS_DRAW = "views-draw";
export const CONCEPT = "concept";
const CONCEPT_FINAL = "concept-final";
const CONCEPT_FILE = "concept.png";

export type { ProjectConfig, Side } from "../../project/index.ts";

export type Tier = "draft" | "final";

export const TIERS: Record<Tier, { variant: keyof typeof KLEIN_VARIANTS; steps_times: number; size_times: number }> = {
  draft: { variant: "default", steps_times: 1, size_times: 1 },
  final: { variant: "full", steps_times: 2, size_times: 1.5 },
};

export type KleinAsset = {
  id: string;
  kind: string;
  prompt: string;
  seed: number;
  style?: string;
  editStyle?: string;
  width?: number;
  height?: number;
  direction?: number;
  entries?: string[];
  subject?: string;
  pose?: SubjectPose;
  subjectImage?: SubjectImage;
  styleImages?: StyleImage[];
};

const sixteenths = (length: number) => Math.round(length / 16) * 16;

export function canvasOf(
  asset: KleinAsset,
  profile: ProjectConfig,
  tier: Tier,
): Pick<KleinParams, "variant" | "tier" | "width" | "height" | "steps"> {
  const square = kindOf(profile, asset.kind).square === true;
  const { variant, steps_times, size_times } = TIERS[tier];
  const { canvas } = profile;
  return {
    variant,
    tier,
    width: sixteenths((asset.width ?? (square ? canvas.square_side : canvas.width)) * size_times),
    height: sixteenths((asset.height ?? (square ? canvas.square_side : canvas.height)) * size_times),
    steps: canvas.steps * steps_times,
  };
}

export const conceptDraw = (asset: KleinAsset, profile: ProjectConfig): Pick<Draw, "prompt" | "references"> => ({
  prompt: withReferenceClauses(conceptPrompt(profile, asset, asset.style), {
    ...asset,
    redrawnPose: redrawnPose(profile, asset),
  }),
  references: Object.keys(styleReferences(asset)),
});

export const conceptParams = (asset: KleinAsset, profile: ProjectConfig): KleinParams => ({
  ...canvasOf(asset, profile, "draft"),
  seed: asset.seed,
  draws: [{ output: CONCEPT_FILE, ...conceptDraw(asset, profile) }],
});

export const finalConceptParams = (asset: KleinAsset, profile: ProjectConfig): KleinParams => ({
  ...canvasOf(asset, profile, "final"),
  seed: asset.seed,
  draws: [
    {
      output: CONCEPT_FILE,
      prompt: redrawPrompt(profile, asset, asset.editStyle),
      references: [`${CONCEPT}/${CONCEPT_FILE}`],
    },
  ],
});

export function styleInputsOf(stage: string, asset: KleinAsset): Pick<Batch["assets"][number], "inputs"> {
  const references = styleReferences(asset);
  return Object.keys(references).length ? { inputs: { [stage]: references } } : {};
}

const viewFile = (side: Side) => `concept_${side}.png`;

export function viewsDrawParams(asset: KleinAsset, profile: ProjectConfig, tier: Tier = "draft"): KleinParams {
  const front = `${tier === "final" ? CONCEPT_FINAL : CONCEPT}/${CONCEPT_FILE}`;
  const draws: Draw[] = sidesOf(profile, asset).map((side) => ({
    output: viewFile(side),
    prompt: viewPrompt(profile, asset, side),
    references: [front],
  }));
  return { ...canvasOf(asset, profile, tier), seed: asset.seed + 1, draws };
}

export function viewsParams(asset: KleinAsset, profile: ProjectConfig, tier: Tier = "draft"): ViewsParams {
  const sides = sidesOf(profile, asset);
  const opposite: Pick<ViewsParams, "opposite"> =
    sides.includes("left") && sides.includes("right") ? { opposite: [viewFile("left"), viewFile("right")] } : {};
  return {
    ...viewsDrawParams(asset, profile, tier),
    drawn: VIEWS_DRAW,
    ...opposite,
    facing_redraws: profile.facing_redraws,
    redraw_worker: KLEIN,
  };
}

export const kleinWorker = ({
  url = KLEIN_URL,
  image = null,
  sentTogether = JOBS_SENT_TOGETHER,
  rental,
}: {
  url?: string;
  image?: string | null;
  sentTogether?: number;
  rental?: RentalSpec;
} = {}): Worker => ({
  transport: { kind: "http", url, batch: sentTogether },
  tool: KLEIN_TOOL,
  image,
  variants: KLEIN_VARIANTS,
  ...(rental ? { rental } : {}),
});

export const viewsWorker = (): Worker => ({
  transport: { kind: "in-process", stage: VIEWS },
  tool: { name: "thurcast-views", version: "1.0.0" },
  image: null,
  variants: KLEIN_VARIANTS,
});

export type KleinBatch = {
  name: string;
  project: string;
  round: string;
  assets: KleinAsset[];
  url?: string;
  image?: string | null;
  profile: ProjectConfig;
  tier?: Tier;
  stages?: "concept" | "concept and views";
  placement?: Placement;
  gates?: { concept?: Gate; views?: Gate };
};

export function kleinBatch({
  name,
  project,
  round,
  assets,
  url,
  image,
  profile,
  tier = "draft",
  stages = "concept and views",
  placement = "local",
  gates = {},
}: KleinBatch): Batch {
  const withViews = stages === "concept and views";
  const without = assets.filter((asset) => sidesOf(profile, asset).length === 0).map((asset) => asset.id);
  if (withViews && without.length > 0)
    throw new Error(
      `batch ${name}: ${without.join(", ")} have no views to draw; give them a batch of their own with stages "concept"`,
    );
  const conceptGate = gates.concept ?? "owner";
  const front = tier === "final" ? CONCEPT_FINAL : CONCEPT;
  const stage = (stageName: string, worker: string, needs: string[], gate: Gate): Batch["stages"][number] => ({
    stage: stageName,
    worker,
    needs,
    params: {},
    gate,
    placement,
  });
  return {
    version: 2,
    name,
    project,
    round,
    workers: {
      [KLEIN]: kleinWorker({ ...(url === undefined ? {} : { url }), ...(image === undefined ? {} : { image }) }),
      ...(withViews ? { [VIEWS]: viewsWorker() } : {}),
    },
    stages: [
      stage(CONCEPT, KLEIN, [], conceptGate),
      ...(tier === "final" ? [stage(CONCEPT_FINAL, KLEIN, [CONCEPT], conceptGate)] : []),
      ...(withViews
        ? [
            stage(VIEWS_DRAW, KLEIN, [front], "checks"),
            stage(VIEWS, VIEWS, [front, VIEWS_DRAW], gates.views ?? "owner"),
          ]
        : []),
    ],
    assets: assets.map((asset) => ({
      id: asset.id,
      kind: asset.kind,
      ...styleInputsOf(CONCEPT, asset),
      params: {
        [CONCEPT]: conceptParams(asset, profile),
        ...(tier === "final" ? { [CONCEPT_FINAL]: finalConceptParams(asset, profile) } : {}),
        ...(withViews
          ? { [VIEWS_DRAW]: viewsDrawParams(asset, profile, tier), [VIEWS]: viewsParams(asset, profile, tier) }
          : {}),
      },
    })),
  };
}

export const HQ_SEEDS = 2;

const DEFAULT_LANE_MODELS = { previews: "klein-4b", "batch-a": "klein-base-4b" } as const;

export const laneModel = (profile: ProjectConfig, lane: keyof typeof DEFAULT_LANE_MODELS): KleinModel =>
  profile.workflow?.models?.[lane] ?? DEFAULT_LANE_MODELS[lane];

export type { PinnedFile } from "./style.ts";

export type BatchAAsset = KleinAsset & { reference: PinnedFile };

export type BatchA = {
  name: string;
  project: string;
  round: string;
  assets: BatchAAsset[];
  profile: ProjectConfig;
  rental: RentalSpec;
  image?: string | null;
  cutout?: Record<string, unknown>;
};

export const cutoutWorker = (): Worker => ({
  transport: { kind: "in-process", stage: GATE_2_STAGE },
  tool: { name: "thurcast-cutout", version: "1.0.0" },
  image: null,
  variants: { default: { min_vram_mib: 0 }, cuda: { min_vram_mib: 6000 } },
});

const seedNumbers = Array.from({ length: HQ_SEEDS }, (_, index) => index + 1);
const seedFile = (seed: number) => `seed-${seed}.png`;
const seedViewFile = (seed: number, side: Side) => `seed-${seed}-${side}.png`;
function inputNameOf(file: string): string {
  const [stageName, round, ...rest] = file.split("/");
  if (!stageName || !round || rest.length === 0)
    throw new Error(`the reference ${file} is not a stage output: it must be <stage>/<round>/<file>`);
  return `${stageName}/${rest.join("/")}`;
}

export const hqConceptParams = (asset: BatchAAsset, profile: ProjectConfig): KleinParams => ({
  ...canvasOf(asset, profile, "final"),
  model: laneModel(profile, "batch-a"),
  seed: asset.seed,
  draws: seedNumbers.map((seed) => ({
    output: seedFile(seed),
    prompt: redrawPrompt(profile, asset, asset.editStyle),
    references: [inputNameOf(asset.reference.file)],
    seed: asset.seed + seed - 1,
  })),
});

export const hqViewsParams = (asset: BatchAAsset, profile: ProjectConfig): KleinParams => ({
  ...canvasOf(asset, profile, "final"),
  model: laneModel(profile, "batch-a"),
  seed: asset.seed + HQ_SEEDS,
  draws: seedNumbers.flatMap((seed) =>
    sidesOf(profile, asset).map((side) => ({
      output: seedViewFile(seed, side),
      prompt: viewPrompt(profile, asset, side),
      references: [`${CONCEPT}/${seedFile(seed)}`],
    })),
  ),
});

export function batchA({ name, project, round, assets, profile, rental, image = null, cutout = {} }: BatchA): Batch {
  const without = assets.filter((asset) => sidesOf(profile, asset).length === 0).map((asset) => asset.id);
  if (without.length > 0) throw new Error(`batch ${name}: ${without.join(", ")} have no views to draw`);
  const rented = (stageName: string, needs: string[]): Batch["stages"][number] => ({
    stage: stageName,
    worker: KLEIN,
    needs,
    params: {},
    gate: "checks",
    placement: "rented",
  });
  return {
    version: 2,
    name,
    project,
    round,
    workers: { [KLEIN]: kleinWorker({ image, rental }), [GATE_2_STAGE]: cutoutWorker() },
    stages: [
      rented(CONCEPT, []),
      rented(VIEWS, [CONCEPT]),
      {
        stage: GATE_2_STAGE,
        worker: GATE_2_STAGE,
        needs: [CONCEPT, VIEWS],
        params: cutout,
        gate: "owner",
        placement: "local",
      },
    ],
    assets: assets.map((asset) => ({
      id: asset.id,
      kind: asset.kind,
      params: { [CONCEPT]: hqConceptParams(asset, profile), [VIEWS]: hqViewsParams(asset, profile) },
      inputs: { [CONCEPT]: { [inputNameOf(asset.reference.file)]: asset.reference } },
    })),
  };
}
