import Type, { type Static } from "typebox";
import { NAME_PATTERN } from "./common.ts";

const closed = { additionalProperties: false } as const;
const text = Type.String({ minLength: 1 });
const count = (description: string) => Type.Integer({ minimum: 1, description });

export const STAGE_KINDS = ["run", "gate", "agent"] as const;
export const STAGE_PLACES = ["local-gpu", "rented-gpu", "local-cpu", "any"] as const;
export const STEP_KINDS = [
  "image-generator",
  "3d-generator",
  "texture-generator",
  "cutout",
  "retopology",
  "bake",
  "rig",
  "review",
] as const;
export const STORAGE_ROOTS = ["store", "bulk"] as const;
export const DECIDERS = ["owner", "editor", "agent"] as const;
export const ON_FAIL = ["retry-once", "retry-3", "back", "block", "skip"] as const;

export const PipelineStage = Type.Object(
  {
    id: Type.String({ pattern: "^[a-z0-9][a-z0-9_-]*$", description: "unique in the pipeline; the board's stage id" }),
    label: Type.String({ minLength: 1, description: "the name every surface shows" }),
    kind: Type.Enum(STAGE_KINDS, {
      description: "run: a worker does it; gate: someone decides before assets go on; agent: an agent does it",
    }),
    steps: Type.Array(text, {
      description:
        "the batch stages it covers, in order; for a gate, the stages whose approval it is. A step belongs to one run or agent stage only",
    }),
    step_kind: Type.Optional(Type.Enum(STEP_KINDS, { description: "what kind of step it is; a gate is a review" })),
    place: Type.Optional(Type.Enum(STAGE_PLACES, { description: "where its steps run" })),
    gpu: Type.Optional(Type.String({ minLength: 1, description: "the name of the local GPU it runs on" })),
    account: Type.Optional(
      Type.String({
        pattern: NAME_PATTERN,
        description: "the rental account a rented-gpu stage asks, or any; any when absent",
      }),
    ),
    storage: Type.Optional(
      Type.Enum(STORAGE_ROOTS, {
        description: "the storage root its outputs go to: the project's store or its bulk folder",
      }),
    ),
    worker: Type.Optional(Type.String({ description: "the worker that runs its steps" })),
    model: Type.Optional(Type.String({ description: "the worker's model or script" })),
    decides: Type.Optional(
      Type.Enum(DECIDERS, { description: "the decider the page editor shows for a gate; every gate is the person's" }),
    ),
    reviews: Type.Optional(Type.String({ minLength: 1, description: "what a gate's decider reviews" })),
    input: Type.Optional(Type.String({ description: "what it takes in, as an earlier stage's output names it" })),
    output: Type.Optional(Type.String({ description: "what it hands on" })),
    tries: Type.Optional(count("tries per asset")),
    keep: Type.Optional(count("how many tries it keeps, best first")),
    parallel: Type.Optional(count("jobs it runs at once")),
    timeout_min: Type.Optional(count("minutes a job may take before it fails")),
    cost_cap: Type.Optional(Type.Number({ minimum: 0, description: "the most one asset may spend in it, in dollars" })),
    on_pass: Type.Optional(
      Type.String({ description: "next (the default), done, or the id of the stage an asset goes to" }),
    ),
    on_fail: Type.Optional(Type.Enum(ON_FAIL, { description: "what happens to an asset when it fails" })),
    board: Type.Optional(Type.Boolean({ description: "false hides its column; the asset strips still count it" })),
    optional: Type.Optional(Type.Boolean({ description: "an asset may skip it" })),
  },
  closed,
);
export type PipelineStage = Static<typeof PipelineStage>;

export const Pipeline = Type.Object(
  {
    name: Type.Optional(text),
    stages: Type.Array(PipelineStage, { description: "the board's columns, left to right" }),
  },
  { ...closed, description: "a project's stages: the board, the counts and the gate queues follow it" },
);
export type Pipeline = Static<typeof Pipeline>;

export const PipelineVersions = Type.Object(
  {
    version: Type.Literal(1),
    versions: Type.Array(
      Type.Object(
        {
          n: Type.Integer({ minimum: 1 }),
          at: Type.String({ description: "when it was saved, ISO 8601" }),
          pipeline: Pipeline,
        },
        closed,
      ),
      { description: "every saved pipeline, oldest first; only the pages read the last one" },
    ),
  },
  { ...closed, title: "Pipeline versions", description: "_pipeline/pipeline.json: a project's saved pipelines" },
);
export type PipelineVersions = Static<typeof PipelineVersions>;

export const PipelineCarriedOver = Type.Object(
  {
    version: Type.Literal(1),
    at: Type.String({ description: "when it was done, ISO 8601" }),
    pipeline_version: Type.Integer({ minimum: 0, description: "the saved pipeline it read; 0 when there was none" }),
  },
  {
    ...closed,
    title: "Pipeline carried over",
    description:
      "_pipeline/pipeline-carried-over.json: the run settings of the saved pipeline were written into the queued batches, once",
  },
);
export type PipelineCarriedOver = Static<typeof PipelineCarriedOver>;
