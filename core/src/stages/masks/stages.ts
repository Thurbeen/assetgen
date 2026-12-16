import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import Type, { type TSchema, type Static } from "typebox";
import { parse } from "../../contract.ts";
import type { JobResult } from "../../documents.ts";
import { decodeRgb, encodeRgb, type Pixels } from "../../image/pixels.ts";
import { JobFailure, type JobRun } from "../../runner/transport.ts";
import { badgeMasked, badgeScaled } from "./badge.ts";
import { hexMasked } from "./hex.ts";

const CONCEPT = "concept.png";
const PINNED: Record<string, string> = (
  JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "..", "package.json"), "utf8")) as {
    dependencies: Record<string, string>;
  }
).dependencies;

const closed = { additionalProperties: false };
const share = Type.Number({ exclusiveMinimum: 0, maximum: 1 });
const Colour = Type.Tuple([
  Type.Integer({ minimum: 0, maximum: 255 }),
  Type.Integer({ minimum: 0, maximum: 255 }),
  Type.Integer({ minimum: 0, maximum: 255 }),
]);
const redo = { redo_comments: Type.Optional(Type.Array(Type.String())) };

export const HexMaskParams = Type.Object(
  { radius_share: Type.Number({ exclusiveMinimum: 0, maximum: 0.5 }), background: Colour, ...redo },
  closed,
);
export const BadgeMaskParams = Type.Object({ background: Colour, ...redo }, closed);
export const BadgeScaleParams = Type.Object(
  {
    background: Colour,
    radius_share: share,
    small_radius_share: share,
    rim: Type.Object({ red_over_blue: Type.Number(), darkest: Type.Number(), lightest: Type.Number() }, closed),
    ...redo,
  },
  closed,
);

type Step = { image: Pixels; metrics: Record<string, unknown> } | { unchanged: string };

function conceptOf(run: JobRun): { bytes: Uint8Array; image: Pixels } {
  const named = Object.entries(run.job.inputs).filter(([name]) => basename(name) === CONCEPT);
  const [only] = named;
  if (named.length !== 1 || !only)
    throw new JobFailure(`the stage ${run.job.stage} wants one input named ${CONCEPT} and was given ${named.length}`);
  const bytes = readFileSync(join(run.dir, only[1].path));
  return { bytes, image: decodeRgb(bytes, only[0]) };
}

function stage<Params extends TSchema>(params: Params, change: (image: Pixels, params: Static<Params>) => Step) {
  return async (run: JobRun): Promise<JobResult> => {
    const concept = conceptOf(run);
    const step = change(concept.image, parse(params, run.job.params, `the ${run.job.stage} params`));
    const bytes = "image" in step ? encodeRgb(step.image) : concept.bytes;
    writeFileSync(join(run.dir, run.job.output_dir, CONCEPT), bytes);
    return {
      version: 2,
      job_key: run.job.job_key,
      status: "ok",
      outputs: { [CONCEPT]: createHash("sha256").update(bytes).digest("hex") },
      metrics: "image" in step ? { changed: true, ...step.metrics } : { changed: false, why: step.unchanged },
      model_revision: null,
      tool_versions: { "fast-png": PINNED["fast-png"] ?? "unknown" },
    };
  };
}

export const hexMaskStage = stage(HexMaskParams, (image, hexagon) => {
  if (image.width !== image.height)
    throw new JobFailure(`the hexagon mask wants a square image and was given ${image.width}x${image.height}`);
  return { image: hexMasked(image, hexagon), metrics: {} };
});

export const badgeMaskStage = stage(BadgeMaskParams, (image, { background }) => {
  const masked = badgeMasked(image, background);
  return "image" in masked ? { image: masked.image, metrics: { circle: masked.circle } } : masked;
});

export const badgeScaleStage = stage(BadgeScaleParams, (image, set) => {
  const scaled = badgeScaled(image, set);
  return "image" in scaled ? { image: scaled.image, metrics: { rim: scaled.rim } } : scaled;
});
