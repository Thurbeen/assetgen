import Type, { type Static } from "typebox";

export const DENSE_MODEL_NAMES = ["trellis-2", "direct3d-v3"] as const;
export const DENSE_RESOLUTIONS = [1024, 1536] as const;
export const MOST_TRIANGLES = 5_000_000;

export const DenseParams = Type.Object(
  {
    model: Type.Enum([...DENSE_MODEL_NAMES], {
      description:
        "trellis-2 makes a textured mesh from a picture; direct3d-v3 refines that mesh from a normal map of the same picture",
    }),
    repository: Type.String({
      description: "where the model's files come from; the worker refuses another than its own",
    }),
    revision: Type.String({
      pattern: "^[0-9a-f]{40}$",
      description: "the repository's commit; the worker refuses another than its own",
    }),
    licence: Type.String({ description: "the licences of the model and of its image encoder" }),
    seed: Type.Integer({ minimum: 0 }),
    resolution: Type.Unsafe<(typeof DENSE_RESOLUTIONS)[number]>({
      type: "integer",
      enum: [...DENSE_RESOLUTIONS],
      description: "the grid the shape is made on; a job that does not fit in the GPU's memory fails",
    }),
    triangles: Type.Integer({
      minimum: 1,
      maximum: MOST_TRIANGLES,
      description: "the most triangles of the reduced mesh",
    }),
    leave_full_mesh: Type.Optional(
      Type.Literal(true, {
        description: "the full mesh is counted on the machine and left out of the outputs; absent when it comes home",
      }),
    ),
    redo_comments: Type.Optional(
      Type.Array(Type.String(), { description: "the redo comments the runner adds; the worker does not read them" }),
    ),
  },
  {
    additionalProperties: false,
    title: "Dense job params",
    description: "the params of a job of the dense shape worker: one model, one seed, one picture",
  },
);

export type DenseParams = Static<typeof DenseParams>;
export type DenseModel = DenseParams["model"];
