import type { Batch, Gate, Placement, Worker } from "../../runner/schema.ts";
import type { KleinProfile, Side } from "./profile.ts";
import type { Draw, KleinParams, ViewsParams } from "./schema.ts";

export const KLEIN_TOOL = { name: "klein", version: "1.0.0" };
export const KLEIN_VARIANTS = { default: { min_vram_mib: 7500 }, full: { min_vram_mib: 13312 } };
export const KLEIN_URL = "http://127.0.0.1:8188";
export const JOBS_SENT_TOGETHER = 16;

const KLEIN = "klein";
const VIEWS = "views";
const VIEWS_DRAW = "views-draw";
const CONCEPT = "concept";
const CONCEPT_FINAL = "concept-final";
const CONCEPT_FILE = "concept.png";

export { type KleinProfile, readKleinProfile, type Side } from "./profile.ts";

export const viewsOf = (kind: string, profile: KleinProfile): readonly Side[] =>
  Object.hasOwn(profile.views_of_kind, kind) ? (profile.views_of_kind[kind] as Side[]) : [];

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
  sides?: readonly Side[];
};

const escaped = (phrase: string) => phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function viewsPrompt(prompt: string, frontPhrases: readonly string[]): string {
  if (frontPhrases.length === 0) return prompt.trim();
  const asked = new RegExp(`(,\\s*)?\\b(${frontPhrases.map(escaped).join("|")})\\b(,)?`, "gi");
  return prompt
    .replace(asked, (_phrase, before: string | undefined, _said, after: string | undefined) =>
      before && after ? "," : "",
    )
    .replace(/\s+([.,])/g, "$1")
    .replaceAll("..", ".")
    .trim();
}

export const conceptPrompt = (prompt: string, style: string): string => `${prompt}. ${style}`;

export const redrawPrompt = (prompt: string, editStyle: string): string => `${editStyle} ${prompt}`.trim();

export const sidePrompt = (profile: KleinProfile, side: Side, prompt: string): string =>
  `${profile.sides[side]} ${profile.consistency} ${prompt}`.trim();

const sixteenths = (length: number) => Math.round(length / 16) * 16;

function canvasOf(
  asset: KleinAsset,
  profile: KleinProfile,
  tier: Tier,
): Pick<KleinParams, "variant" | "tier" | "width" | "height" | "steps"> {
  const square = profile.square_kinds.includes(asset.kind);
  const { variant, steps_times, size_times } = TIERS[tier];
  return {
    variant,
    tier,
    width: sixteenths((asset.width ?? (square ? profile.square_side : profile.width)) * size_times),
    height: sixteenths((asset.height ?? (square ? profile.square_side : profile.height)) * size_times),
    steps: profile.steps * steps_times,
  };
}

export const conceptParams = (asset: KleinAsset, profile: KleinProfile): KleinParams => ({
  ...canvasOf(asset, profile, "draft"),
  seed: asset.seed,
  draws: [{ output: CONCEPT_FILE, prompt: conceptPrompt(asset.prompt, asset.style ?? profile.style), references: [] }],
});

export const finalConceptParams = (asset: KleinAsset, profile: KleinProfile): KleinParams => ({
  ...canvasOf(asset, profile, "final"),
  seed: asset.seed,
  draws: [
    {
      output: CONCEPT_FILE,
      prompt: redrawPrompt(asset.prompt, asset.editStyle ?? profile.edit_style),
      references: [`${CONCEPT}/${CONCEPT_FILE}`],
    },
  ],
});

const sidesOf = (asset: KleinAsset, profile: KleinProfile): readonly Side[] =>
  asset.sides ?? viewsOf(asset.kind, profile);

const viewFile = (side: Side) => `concept_${side}.png`;

export function viewsDrawParams(asset: KleinAsset, profile: KleinProfile, tier: Tier = "draft"): KleinParams {
  const front = `${tier === "final" ? CONCEPT_FINAL : CONCEPT}/${CONCEPT_FILE}`;
  const draws: Draw[] = sidesOf(asset, profile).map((side) => ({
    output: viewFile(side),
    prompt: sidePrompt(profile, side, viewsPrompt(asset.prompt, profile.front_phrases)),
    references: [front],
  }));
  return { ...canvasOf(asset, profile, tier), seed: asset.seed + 1, draws };
}

export function viewsParams(asset: KleinAsset, profile: KleinProfile, tier: Tier = "draft"): ViewsParams {
  const sides = sidesOf(asset, profile);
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
}: {
  url?: string;
  image?: string | null;
  sentTogether?: number;
} = {}): Worker => ({
  transport: { kind: "http", url, batch: sentTogether },
  tool: KLEIN_TOOL,
  image,
  variants: KLEIN_VARIANTS,
});

export const viewsWorker = (): Worker => ({
  transport: { kind: "in-process", stage: VIEWS },
  tool: { name: "assetgen-views", version: "1.0.0" },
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
  profile: KleinProfile;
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
  const without = assets.filter((asset) => sidesOf(asset, profile).length === 0).map((asset) => asset.id);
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
