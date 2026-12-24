import { existsSync } from "node:fs";
import { fileIn } from "../../core/src/bulk.ts";
import type { Manifest, Review } from "../../core/src/documents.ts";
import type { Batch } from "../../core/src/runner/schema.ts";
import { mediaOf, type StepFile } from "../../core/src/steps.ts";
import { redrawsAReference } from "../../core/src/workers/klein/style.ts";

export type EarlierRound = { round: string; note: string; pictures: string[] };
export type Subject = { picture: string } | { text: string };
export type DrawnFrom = { earlier?: EarlierRound; subject?: Subject };

type Drawn = {
  store: string;
  asset: string;
  round: string;
  stage: string;
  manifest: Manifest | undefined;
  reviews: Review[];
  spec: Batch["assets"][number] | undefined;
  inputs: StepFile[];
};
type Draw = { prompt?: unknown; references?: unknown };

export const picturesIn = (store: string, paths: string[]) =>
  paths.filter((path) => mediaOf(path) === "image" && existsSync(fileIn(store, path)));

const recordOf = ({ manifest, round, stage }: Drawn) => manifest?.rounds[round]?.stages[stage];

function redoAnsweredBy(drawn: Drawn): Review | undefined {
  const { reviews, round, manifest } = drawn;
  const latest = new Map(reviews.map((review) => [review.round, review]));
  const redos = reviews.filter(
    (review) => review.decision === "redo" && review.round !== round && latest.get(review.round) === review,
  );
  const comments = recordOf(drawn)?.params.redo_comments;
  const answered = Array.isArray(comments) ? String(comments.at(-1)) : undefined;
  const createdAt = Date.parse(manifest?.rounds[round]?.created_at ?? "");
  return redos.findLast(({ comment, at }) =>
    answered === undefined ? Date.parse(at) < createdAt : answered.includes(comment),
  );
}

function earlierRound(drawn: Drawn): EarlierRound | undefined {
  const redo = redoAnsweredBy(drawn);
  if (!redo) return undefined;
  const paths = Object.keys(redo.outputs).map((path) => `${drawn.asset}/${path}`);
  return { round: redo.round, note: redo.comment, pictures: picturesIn(drawn.store, paths) };
}

function pictureDrawnFrom(drawn: Drawn, draw: Draw | undefined): string | undefined {
  const { store, asset, stage, spec, inputs } = drawn;
  const recorded = recordOf(drawn)?.inputs ?? {};
  const pictures = Object.keys(recorded).filter((name) => mediaOf(name) === "image");
  const named = Array.isArray(draw?.references) ? draw.references : pictures.length === 1 ? pictures : [];
  const name = named[0];
  if (typeof name !== "string" || (typeof draw?.prompt === "string" && !redrawsAReference(draw.prompt)))
    return undefined;
  const pinned = spec?.inputs?.[stage]?.[name];
  const path =
    pinned && pinned.sha256 === recorded[name]
      ? `${asset}/${pinned.file}`
      : inputs.find((input) => input.name === name)?.path;
  return path ? picturesIn(store, [path])[0] : undefined;
}

function textDrawnFrom({ spec }: Drawn, draw: Draw | undefined): string | undefined {
  const prompt = typeof draw?.prompt === "string" ? draw.prompt : undefined;
  const brief = spec?.brief?.prompt.trim();
  return brief && prompt?.includes(brief) ? brief : prompt;
}

function subject(drawn: Drawn): Subject | undefined {
  const draws = recordOf(drawn)?.params.draws;
  const draw = Array.isArray(draws) ? (draws[0] as Draw) : undefined;
  const picture = pictureDrawnFrom(drawn, draw);
  if (picture) return { picture };
  const text = textDrawnFrom(drawn, draw);
  return text ? { text } : undefined;
}

export function drawnFrom(drawn: Drawn): DrawnFrom {
  const earlier = earlierRound(drawn);
  const from = subject(drawn);
  return { ...(earlier ? { earlier } : {}), ...(from ? { subject: from } : {}) };
}
