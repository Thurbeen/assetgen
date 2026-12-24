import type { Manifest, Review } from "./documents.ts";
import { own } from "./runner/files.ts";

export const PREVIEW_STAGE = "preview";

export const WAITS_FOR_A_RENTAL = "batch A waits for a rental";

export const DESIGN_OUTPUT = /(?:^|\/)design-(\d+)\.png$/;

export const designFile = (design: number) => `design-${design}.png`;

export const designsIn = (paths: string[]): number => paths.filter((path) => DESIGN_OUTPUT.test(path)).length;

export type PastPick = { round: string; design: number; at: string; current: boolean; started: string[] };

const PICKED = /^picked design (\d+)$/;

export function stagesFedBy(manifest: Manifest | undefined, sha256: string): string[] {
  const fed = Object.values(manifest?.rounds ?? {}).flatMap(({ stages }) =>
    Object.entries(stages).flatMap(([stage, record]) =>
      stage !== PREVIEW_STAGE && Object.values(record.inputs).includes(sha256) ? [stage] : [],
    ),
  );
  return [...new Set(fed)];
}

export function pickedBy(review: Review): number | undefined {
  const files = Object.keys(review.outputs).filter((path) => DESIGN_OUTPUT.test(path));
  const only = files.length === 1 ? files[0] : undefined;
  const design = Number(PICKED.exec(review.comment)?.[1] ?? DESIGN_OUTPUT.exec(only ?? "")?.[1]);
  return review.stage === PREVIEW_STAGE && review.decision === "approved" && design ? design : undefined;
}

export function picksOf(asset: string, reviews: Review[], manifest: Manifest | undefined): PastPick[] {
  const picks = reviews.flatMap((review) => {
    const design = Number(PICKED.exec(review.comment)?.[1]);
    if (review.asset !== asset || review.stage !== PREVIEW_STAGE || review.decision !== "approved" || !design)
      return [];
    const sha256 = own(review.outputs, `${PREVIEW_STAGE}/${review.round}/${designFile(design)}`);
    return [{ round: review.round, design, at: review.at, started: sha256 ? stagesFedBy(manifest, sha256) : [] }];
  });
  return picks.map((pick, index) => ({ ...pick, current: index === picks.length - 1 })).reverse();
}
