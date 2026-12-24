import Type, { type Static } from "typebox";

const closed = { additionalProperties: false } as const;

const Draw = Type.Object(
  {
    output: Type.String({
      pattern: "^[A-Za-z0-9][A-Za-z0-9._-]*\\.png$",
      description: "the PNG file the draw writes in the job's output_dir",
    }),
    prompt: Type.String({ minLength: 1, description: "the whole prompt, composed by the core" }),
    references: Type.Array(Type.String(), {
      description: "names of the job's inputs the image is redrawn from, in order; none for text to image",
    }),

    seed: Type.Optional(Type.Integer({ minimum: 0, description: "the seed of this draw; the job's seed when absent" })),
  },
  closed,
);

export const KLEIN_MODELS = ["klein-4b", "klein-base-4b"] as const;

export const FINAL_MODEL_NAMES = ["flux-3-image-klein"] as const;

const MODEL_PINS =
  "klein-4b is distilled FLUX.2 klein 4B, klein-base-4b is FLUX.2 klein base 4B; the worker pins each by revision";

export const KleinModel = Type.Enum([...KLEIN_MODELS], { description: MODEL_PINS });

export type KleinModel = Static<typeof KleinModel>;

export const FinalModel = Type.Enum([...FINAL_MODEL_NAMES], {
  description: "the model that redraws a picked preview as a final image, on a rented GPU",
});

export type FinalModel = Static<typeof FinalModel>;

const drawing = {
  model: Type.Optional(
    Type.Enum([...KLEIN_MODELS, ...FINAL_MODEL_NAMES], {
      description: `${MODEL_PINS}; flux-3-image-klein draws final images; klein-base-4b when absent`,
    }),
  ),
  variant: Type.Optional(Type.String({ description: "a variant the worker declares; default when absent" })),
  tier: Type.Optional(
    Type.Enum(["draft", "final"], {
      description: "the quality tier the core built the job for; the worker does not read it",
    }),
  ),
  seed: Type.Integer({ minimum: 0, description: "the seed of every draw of the job that names none" }),
  width: Type.Integer({ minimum: 16, multipleOf: 16 }),
  height: Type.Integer({ minimum: 16, multipleOf: 16 }),
  steps: Type.Integer({ minimum: 1 }),
  draws: Type.Array(Draw, { minItems: 1 }),
  redo_comments: Type.Optional(
    Type.Array(Type.String(), { description: "the redo comments the runner adds; the worker does not read them" }),
  ),
};

export const KleinParams = Type.Object(drawing, {
  ...closed,
  title: "Klein job params",
  description:
    "the params of a job of the klein image worker: the images to draw, each a prompt, a seed and its reference inputs",
});

export const ViewsParams = Type.Object(
  {
    ...drawing,
    drawn: Type.String({ description: "the stage that drew the views; its outputs are this stage's inputs" }),
    opposite: Type.Optional(
      Type.Tuple([Type.String(), Type.String()], {
        description:
          "two outputs that must face opposite ways, such as the left and the right view; the second is the one redrawn",
      }),
    ),
    facing_redraws: Type.Integer({
      minimum: 0,
      description: "the most redraws of the second view before a finding is opened",
    }),
    redraw_worker: Type.String({ description: "the batch's klein worker, asked for each redraw" }),
  },
  closed,
);

export type KleinParams = Static<typeof KleinParams>;
export type ViewsParams = Static<typeof ViewsParams>;
export type Draw = KleinParams["draws"][number];
