import Type, { type Static } from "typebox";
import { FORMER_EVENT_NAME, FORMER_NAME, NAME } from "../compat.ts";
import { FreeForm, MapOf, Name, Sha256, StorePath, Timestamp, Version } from "../schema/common.ts";
import { SubjectPose } from "../schema/references.ts";
import { RentalAccountId, RentalSpec } from "../rental/schema.ts";
import { Origin, Stop, Tool, WorkerImage } from "../schema/store-v2.ts";

const closed = { additionalProperties: false } as const;

const SubprocessTransport = Type.Object(
  {
    kind: Type.Enum(["subprocess"]),
    argv: Type.Array(Type.String(), {
      minItems: 1,
      description: "the command; the runner appends the path of job.json",
    }),
  },
  closed,
);

const HttpTransport = Type.Object(
  {
    kind: Type.Enum(["http"]),
    url: Type.String({
      description:
        "the worker's base URL: POST <url>/jobs takes a job, GET <url>/jobs/<job_key> answers 202 while it runs and 200 with its result",
    }),
    poll_ms: Type.Optional(Type.Integer({ minimum: 1 })),
    batch: Type.Optional(
      Type.Integer({
        minimum: 1,
        description:
          "the most jobs of this worker sent together, in one POST <url>/batches, so the worker loads its model once for them; absent: one job per POST <url>/jobs",
      }),
    ),
  },
  closed,
);

const InProcessTransport = Type.Object(
  {
    kind: Type.Enum(["in-process"]),
    stage: Type.String({
      description: "a stage the core runs in the runner's own process, by its name in core/src/stages/",
    }),
  },
  closed,
);

const Variant = Type.Object(
  {
    min_vram_mib: Type.Integer({
      minimum: 0,
      description: "the VRAM this variant needs; 0 for a job that uses no GPU",
    }),
  },
  closed,
);

export const Worker = Type.Object(
  {
    transport: Type.Union([SubprocessTransport, HttpTransport, InProcessTransport]),
    tool: Tool,
    image: WorkerImage,
    variants: MapOf(Variant, {
      description: "the variants the worker can run, by name; a job picks one with params.variant, else default",
    }),
    rental: Type.Optional(RentalSpec),
  },
  closed,
);

export const Gate = Type.Enum(["checks", "qa", "owner"], {
  description:
    "what the stage's outputs must reach before a later stage starts from them: checked, qa-passed or approved",
});

export const Placement = Type.Enum(["local", "cpu", "rented", "auto"], {
  description: "where its jobs run: local (the local GPU), cpu (never the GPU), rented or auto; absent: local",
});

export const StorageRoot = Type.Enum(["store", "bulk"], {
  description: "where its outputs are written: the store or the bulk folder; absent: the bulk folder when one is set",
});

export const INPUT_PATTERN = "^[A-Za-z0-9][A-Za-z0-9._-]*(/[A-Za-z0-9][A-Za-z0-9._-]*)*$";

const InputNames = Type.Record(Type.String({ pattern: INPUT_PATTERN }), Type.String(), {
  additionalProperties: false,
  minProperties: 1,
});

const BatchStage = Type.Object(
  {
    stage: Name,
    label: Type.Optional(Type.String({ minLength: 1, description: "the name shown for the stage; absent: its id" })),
    worker: Type.String(),
    needs: Type.Array(Name, { description: "the earlier stages whose outputs are this stage's inputs" }),
    takes: Type.Optional(
      MapOf(Type.Union([Type.Array(Type.String(), { minItems: 1 }), InputNames]), {
        description:
          "the outputs taken from a stage named in needs, by that stage: a list of outputs, or the output each input name stands for; every output of a stage it does not name",
      }),
    ),
    params: FreeForm,
    gate: Gate,
    placement: Type.Optional(Placement),
    gpu: Type.Optional(Type.String({ minLength: 1, description: "the name of the local GPU it runs on" })),
    account: Type.Optional(RentalAccountId),
    storage: Type.Optional(StorageRoot),
    parallel: Type.Optional(Type.Integer({ minimum: 1, description: "the most of its jobs sent together" })),
    timeout_min: Type.Optional(Type.Integer({ minimum: 1, description: "minutes a job may run before it fails" })),
    origin: Type.Optional(Origin),
  },
  closed,
);

const PinnedInput = Type.Object(
  {
    file: StorePath,
    sha256: Sha256,
  },
  { ...closed, description: "a file of the asset's folder, pinned by the sha256 it had when it was chosen" },
);

const PinnedInputs = Type.Record(Type.String({ pattern: INPUT_PATTERN }), PinnedInput, {
  additionalProperties: false,
  description: "inputs by name, a relative path in the job's inputs folder",
});

const BatchAsset = Type.Object(
  {
    id: Name,
    kind: Type.String(),
    params: MapOf(FreeForm, { description: "params by stage, laid over the stage's own" }),
    longest_seconds: Type.Optional(
      Type.Integer({
        minimum: 1,
        description:
          "how long the worker may draw each job of this asset before it gives the job up; only the dense worker has such a limit",
      }),
    ),
    inputs: Type.Optional(
      MapOf(PinnedInputs, {
        description:
          "inputs by stage that no stage of the batch produces, such as an approved image from an earlier batch; a stage waits while one is not the file it pins",
      }),
    ),
    approved: Type.Optional(
      Type.Array(Type.Object({ stage: Name, round: Name, gate: Type.Optional(Gate) }, closed), {
        description:
          "stage records of the asset, from an earlier batch, that must stay approved, or stay past the gate they name: every stage of this batch still to run waits while one is not",
      }),
    ),
    brief: Type.Optional(
      Type.Object(
        {
          prompt: Type.String({ minLength: 1 }),
          seed: Type.Integer({ minimum: 0 }),
          style: Type.Optional(Type.String()),
          edit_style: Type.Optional(Type.String()),
          width: Type.Optional(Type.Integer({ minimum: 16 })),
          height: Type.Optional(Type.Integer({ minimum: 16 })),
          direction: Type.Optional(
            Type.Integer({
              minimum: 1,
              description:
                "the version of the artistic direction its style comes from; for an image of a final queue list, whose prompt holds its own style, the one in force when it was queued",
            }),
          ),
          entries: Type.Optional(
            Type.Array(Type.String(), { description: "ids of the reference library entries the asset came from" }),
          ),
          subject: Type.Optional(
            Type.String({ description: "the one of these entries whose picture gives the form and the colours" }),
          ),
          pose: Type.Optional(SubjectPose),
        },
        {
          ...closed,
          description:
            "what the asset is drawn from, kept so a later batch starts from the same brief, as batch A does after gate 1",
        },
      ),
    ),
  },
  closed,
);

export const Batch = Type.Object(
  {
    version: Version(2),
    name: Name,
    title: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 120,
        description:
          "what a person reads instead of the name; no part of any job key; absent: made from the steps and assets",
      }),
    ),
    project: Type.String(),
    round: Name,
    workers: MapOf(Worker),
    stages: Type.Array(BatchStage, { minItems: 1 }),
    assets: Type.Array(BatchAsset, { minItems: 1 }),
    stop_after: Type.Optional(Name),
    regenerates: Type.Optional(
      Type.Object(
        { comment: Type.String({ minLength: 1 }), from: MapOf(Type.Integer({ minimum: 1 })) },
        {
          ...closed,
          description:
            "the batch makes a new version of its assets: what was wrong, and by asset the version it starts from",
        },
      ),
    ),
  },
  { ...closed, title: "Batch", description: "the stages to run for a list of assets, with the workers that run them" },
);

export const BatchState = Type.Enum(["queued", "running", "waiting", "stopped", "done", "failed", "refused"]);

export const QueueEntry = Type.Object(
  {
    version: Version(2),
    state: BatchState,
    added_at: Timestamp,
    batch: Batch,
    refusal: Type.Optional(Type.String()),
    stop: Type.Optional(Stop),
  },
  {
    ...closed,
    title: "Queue entry",
    description: "_pipeline/queue/<name>.json: a batch and where the runner is with it",
  },
);

export const RunnerEvent = Type.Object(
  {
    type: Type.String({
      pattern: `^(${NAME}|${FORMER_NAME}|${FORMER_EVENT_NAME})\\.(stage|batch|rental|asset)\\.[a-z-]+$`,
    }),
    subject: Type.String({
      description:
        "<asset>/<stage> for a stage event, the batch name for a batch event, the instance name for a rental event, the asset for an asset event, <batch>/<worker> for a refused rental",
    }),
    key: Type.String({ description: "unique to the event" }),
    correlation: Type.String({ description: "the batch name, or the asset for an asset event" }),
    data: FreeForm,
  },
  {
    ...closed,
    title: "Runner event",
    description:
      "a thurcast.stage.*, thurcast.batch.* or thurcast.rental.* event the runner publishes, or thurcast.asset.current when a person changes the current version of an asset",
  },
);

export const StoreMarker = Type.Object(
  {
    version: Version(2),
    id: Type.Optional(
      Type.String({
        pattern: "^[0-9a-f]{12}$",
        description:
          "the store's own random id; rented instances are named after it, so a store that moves keeps its instances; a copy of the store shares it",
      }),
    ),
  },
  {
    ...closed,
    title: "Store marker",
    description: "_pipeline/store.json: marks a store the runner may write, created by thurcast init",
  },
);

export type Batch = Static<typeof Batch>;
export type Worker = Static<typeof Worker>;
export type BatchState = Static<typeof BatchState>;
export type QueueEntry = Static<typeof QueueEntry>;
export type RunnerEvent = Static<typeof RunnerEvent>;
export type Gate = Static<typeof Gate>;
export type Placement = Static<typeof Placement>;
export type StorageRoot = Static<typeof StorageRoot>;

const AdapterRound = Type.Object(
  {
    round: Type.Integer({ minimum: 1 }),
    batch: Name,
    asset: Name,
    queued_at: Timestamp,
    approvals: Type.Integer({ minimum: 0, description: "approved stage records counted when the round was queued" }),
    state: Type.Optional(
      Type.Enum(["keep", "drop"], {
        description: "set once, when the round's training record has passed its stage's gate",
      }),
    ),
    sha256: Type.Optional(Sha256),
    verdict: Type.Optional(Type.String()),
  },
  closed,
);

const AdapterLoop = Type.Object(
  {
    every: Type.Integer({ minimum: 1, description: "new approvals that queue the next round" }),
    template: Type.Omit(Batch, ["round", "assets", "regenerates"], {
      description:
        "the round's batch without round and assets; round N runs as batch adapters-<loop>-N; its stage that writes a .safetensors trains",
    }),
    approvals_counted: Type.Integer({ minimum: 0 }),
    rounds: Type.Array(AdapterRound),
  },
  closed,
);

export const AdapterRegistry = Type.Object(
  { version: Version(1), loops: MapOf(AdapterLoop, { description: "adapter loops by name, such as turn or style" }) },
  {
    ...closed,
    title: "Adapter registry",
    description:
      "_pipeline/adapters.json: training rounds per adapter loop; the kept adapter comes from the latest round whose evaluation won",
  },
);

export type AdapterRegistry = Static<typeof AdapterRegistry>;
export type AdapterLoop = Static<typeof AdapterLoop>;
