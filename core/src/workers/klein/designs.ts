import { designFile, PREVIEW_STAGE } from "../../designs.ts";
import { conceptPrompt } from "../../project/index.ts";
import type { Batch } from "../../runner/schema.ts";
import { canvasOf, type KleinAsset, kleinWorker, laneModel, type ProjectConfig } from "./index.ts";
import type { KleinParams } from "./schema.ts";

export const DEFAULT_DESIGNS = 3;
const KLEIN = "klein";

const DESIGNS_PER_RUN = { fewest: 1, most: 4 };

export const designsOf = (profile: ProjectConfig) => profile.designs ?? DEFAULT_DESIGNS;

function designsAskedFor(designs: number): number {
  if (!Number.isInteger(designs) || designs < DESIGNS_PER_RUN.fewest || designs > DESIGNS_PER_RUN.most)
    throw new Error(`a preview run draws ${DESIGNS_PER_RUN.fewest} to ${DESIGNS_PER_RUN.most} designs, not ${designs}`);
  return designs;
}

export const previewParams = (
  asset: KleinAsset,
  profile: ProjectConfig,
  designs = designsOf(profile),
): KleinParams => ({
  ...canvasOf(asset, profile, "draft"),
  model: laneModel(profile, "previews"),
  seed: asset.seed,
  draws: Array.from({ length: designs }, (_, index) => ({
    output: designFile(index + 1),
    prompt: conceptPrompt(profile, asset, asset.style),
    references: [],
    seed: asset.seed + index,
  })),
});

type BatchAsset = Batch["assets"][number];
export type Brief = NonNullable<BatchAsset["brief"]>;

const briefOf = ({ id: _id, kind: _kind, editStyle, ...kept }: KleinAsset): Brief => ({
  ...kept,
  ...(editStyle === undefined ? {} : { edit_style: editStyle }),
});

export const kleinAssetOf = (id: string, kind: string, { edit_style, ...kept }: Brief): KleinAsset => ({
  id,
  kind,
  ...kept,
  ...(edit_style === undefined ? {} : { editStyle: edit_style }),
});

export type PreviewBatch = {
  name: string;
  project: string;
  round: string;
  assets: KleinAsset[];
  profile: ProjectConfig;
  url?: string;
  image?: string | null;
  designs?: number;
};

export function previewBatch({ name, project, round, assets, profile, url, image, designs }: PreviewBatch): Batch {
  const drawn = designs === undefined ? designsOf(profile) : designsAskedFor(designs);
  return {
    version: 2,
    name,
    project,
    round,
    workers: {
      [KLEIN]: kleinWorker({ ...(url === undefined ? {} : { url }), ...(image === undefined ? {} : { image }) }),
    },
    stages: [{ stage: PREVIEW_STAGE, worker: KLEIN, needs: [], params: {}, gate: "owner", placement: "local" }],
    assets: assets.map((asset) => ({
      id: asset.id,
      kind: asset.kind,
      brief: briefOf(asset),
      params: { [PREVIEW_STAGE]: previewParams(asset, profile, drawn) },
    })),
  };
}
