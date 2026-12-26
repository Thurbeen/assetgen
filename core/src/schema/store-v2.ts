import Type from "typebox";
import { FreeForm, HashedFiles, ImageDigest, MapOf, Name, Sha256, StorePath, Timestamp, Version } from "./common.ts";

const closed = { additionalProperties: false } as const;

export const StageState = Type.Enum([
  "queued",
  "running",
  "failed",
  "stopped",
  "produced",
  "checked",
  "qa-passed",
  "approved",
  "redo",
]);

export const Stop = Type.Object(
  { reason: Type.String(), at: Timestamp },
  { ...closed, description: "why and when a person stopped the job; the runner starts it again only after a resume" },
);

export const Tool = Type.Object(
  { name: Type.String(), version: Type.String() },
  { ...closed, description: "a worker's tool, pinned to one version" },
);

export const WorkerImage = Type.Union([ImageDigest, Type.Null()], {
  description: "null for a stage that runs in the core's own process",
});

const Provenance = Type.Object(
  {
    model_revision: Type.Union([Type.String(), Type.Null()]),
    tool_versions: MapOf(Type.String()),
    seed: Type.Union([Type.Integer(), Type.Null()]),
    assetgen_commit: Type.String(),
  },
  closed,
);

export const JobKey = Type.Unsafe<string>({
  ...Sha256,
  description:
    "sha256 of the canonical JSON of the job's stage, asset, inputs (name to sha256), params, tool (name and version) and image",
});

export const Check = Type.Object(
  {
    name: Type.String({ description: "what was checked and the threshold it was held to" }),
    passed: Type.Boolean(),
    value: Type.Union([Type.Number(), Type.Null()], {
      description: "the measured value; null when it could not be measured",
    }),
    limit: Type.Number({ description: "the threshold the job was given" }),
    message: Type.String(),
  },
  { ...closed, description: "the verdict of one automatic check of a stage's outputs against a threshold" },
);

export const GpuSample = Type.Object(
  {
    seconds: Type.Number({
      exclusiveMinimum: 0,
      description: "the time the sample covers; 1 for a worker that samples every second",
    }),
    util: Type.Number({ minimum: 0, maximum: 100, description: "GPU utilisation over the sample, in percent" }),
    memory_mib: Type.Integer({ minimum: 0 }),
    phase: Type.Enum(["load", "compute", "io"], {
      description: "what the worker was doing: loading the model, running it, or reading inputs and writing outputs",
    }),
  },
  closed,
);

export const Origin = Type.Object(
  {
    made: Type.Enum(["outside"]),
    with: Type.Optional(Type.String({ minLength: 1, description: "what made it, as the person who added it says" })),
    licence: Type.Optional(Type.String({ minLength: 1, description: "as the person who added it says" })),
  },
  { ...closed, description: "the stage took in a file that was made outside the pipeline" },
);

const GpuUsed = Type.Object(
  {
    name: Type.Optional(Type.String()),
    memory_mib: Type.Optional(Type.Integer({ description: "the card's total memory, not what the step used" })),
    count: Type.Optional(Type.Integer({ minimum: 1 })),
  },
  closed,
);

const StageRun = Type.Object(
  {
    batch: Type.Optional(Name),
    started_at: Type.Optional(Timestamp),
    ended_at: Type.Optional(Timestamp),
    seconds: Type.Optional(Type.Number({ description: "from started_at to ended_at, of the last attempt" })),
    attempts: Type.Optional(Type.Integer({ minimum: 1, description: "how often this job was started" })),
    started_by: Type.Optional(Type.Object({ kind: Type.Enum(["person", "agent"]), name: Type.String() }, closed)),
    where: Type.Optional(
      Type.Object(
        {
          place: Type.Optional(Type.Enum(["this-computer", "rented"])),
          placement: Type.Optional(Type.Enum(["local", "cpu", "rented"], { description: "the placement it ran with" })),
          provider: Type.Optional(Type.String()),
          account: Type.Optional(Name),
          machine: Type.Optional(
            Type.String({ description: "the record's name in _pipeline/rentals/instances of the rented machine" }),
          ),
          gpu: Type.Optional(GpuUsed),
          cpu: Type.Optional(Type.Literal(true, { description: "the step used no GPU" })),
        },
        closed,
      ),
    ),
    model: Type.Optional(
      Type.Object(
        {
          name: Type.Optional(Type.String()),
          repository: Type.Optional(Type.String()),
          revision: Type.Optional(Type.String()),
          licence: Type.Optional(Type.String()),
        },
        {
          ...closed,
          description:
            "the model the worker reported; name and licence come from core/src/models.ts, or name is the bare name of a worker that gave no revision",
        },
      ),
    ),
    cost: Type.Optional(
      Type.Object(
        {
          usd: Type.Optional(Type.Number()),
          price_per_hour: Type.Optional(Type.Number({ description: "of the whole rented machine, in USD" })),
          basis: Type.Optional(Type.String({ description: "what usd counts" })),
        },
        closed,
      ),
    ),
    origin: Type.Optional(Origin),
  },
  {
    ...closed,
    description:
      "what ran the job, written by the runner alone and no part of the job key; a fact the runner does not know is absent, never guessed",
  },
);

const Stage = Type.Object(
  {
    state: StageState,
    job_key: JobKey,
    inputs: MapOf(Sha256, { description: "input files by name, each named by its sha256" }),
    params: FreeForm,
    tool: Tool,
    image: WorkerImage,
    outputs: HashedFiles,
    metrics: FreeForm,
    checks: Type.Optional(
      Type.Array(Check, {
        description:
          "the automatic checks the stage ran on its outputs; one that did not pass opens a finding and leaves the stage produced, never checked",
      }),
    ),
    provenance: Provenance,
    run: Type.Optional(StageRun),
    error: Type.Optional(Type.String({ description: "why the job failed; present when the state is failed" })),
    stop: Type.Optional(Stop),
  },
  closed,
);

const Round = Type.Object(
  {
    created_at: Timestamp,
    label: Type.Optional(Type.String()),
    redo_of: Type.Optional(Type.String({ description: "the round this one redraws" })),
    comment: Type.Optional(Type.String({ description: "the redo comment this round answers" })),
    version: Type.Optional(
      Type.Integer({
        minimum: 1,
        description:
          "the version of the asset the round belongs to, written when the round is created; absent in an older round, whose version is read from its inputs",
      }),
    ),
    stages: MapOf(Stage),
  },
  closed,
);

export const Manifest = Type.Object(
  {
    version: Version(2),
    project: Type.String(),
    id: Type.String(),
    kind: Type.String(),
    rounds: MapOf(Round, { description: "rounds by name; a round is never rewritten once its outputs are produced" }),
  },
  { ...closed, title: "Asset manifest", description: "<asset>/manifest.json, store contract version 2" },
);

export const Review = Type.Object(
  {
    asset: Type.String(),
    round: Type.String(),
    stage: Type.String(),
    decision: Type.Enum(["approved", "redo", "qa-passed"]),
    comment: Type.String(),
    outputs: Type.Unsafe<Record<string, string>>({
      ...HashedFiles,
      description:
        "the output files this entry decides, each with the sha256 that was reviewed; the decision on a file is void once its bytes differ",
    }),
    by: Type.String(),
    at: Timestamp,
  },
  closed,
);

export const Reviews = Type.Object(
  { version: Version(2), entries: Type.Array(Review) },
  {
    ...closed,
    title: "Stage approvals",
    description:
      "_pipeline/reviews.json: QA passes, approvals and redo requests per output file of a stage, store contract version 2; for each file the latest entry that names it wins",
  },
);

const Finding = Type.Object(
  {
    id: Type.String(),
    asset: Type.Optional(Type.String({ description: "absent for a finding about a whole batch" })),
    batch: Type.Optional(Name),
    round: Type.String(),
    stage: Type.String(),
    source: Type.Enum(["check", "qa", "person", "runner"]),
    severity: Type.Enum(["minor", "major", "blocker"]),
    status: Type.Enum(["open", "fixed", "closed"]),
    what: Type.String(),
    at: Timestamp,
    file: Type.Optional(StorePath),
    fix: Type.Optional(Type.String()),
    redo_round: Type.Optional(Type.String({ description: "the round that answers the finding" })),
  },
  closed,
);

export const Findings = Type.Object(
  { version: Version(2), findings: Type.Array(Finding) },
  { ...closed, title: "QA findings", description: "findings opened by a failed check, a QA agent or a person" },
);

const JobInput = Type.Object(
  { path: StorePath, sha256: Sha256 },
  { ...closed, description: "an input file, at a path relative to the job folder" },
);

export const Job = Type.Object(
  {
    version: Version(2),
    job_key: JobKey,
    asset: Name,
    round: Name,
    stage: Name,
    inputs: MapOf(JobInput),
    params: FreeForm,
    tool: Tool,
    image: WorkerImage,
    assetgen_commit: Type.String(),
    longest_seconds: Type.Optional(
      Type.Integer({
        minimum: 1,
        description:
          "how long the worker may draw this job before it gives it up; only the dense worker has such a limit",
      }),
    ),
    output_dir: Type.Unsafe<string>({
      ...StorePath,
      description: "where the worker writes its output files, relative to the job folder",
    }),
  },
  {
    ...closed,
    title: "Job",
    description:
      "job.json: what a worker receives for one stage of one asset; its paths are relative to the folder that holds it",
  },
);

export const JobResult = Type.Object(
  {
    version: Version(2),
    job_key: JobKey,
    status: Type.Enum(["ok", "failed"]),
    outputs: Type.Unsafe<Record<string, string>>({
      ...HashedFiles,
      description: "the files the worker wrote, by path relative to the job's output_dir, each with its sha256",
    }),
    metrics: FreeForm,
    checks: Type.Optional(Type.Array(Check, { description: "the automatic checks the worker ran on its outputs" })),
    model_revision: Type.Union([Type.String(), Type.Null()]),
    tool_versions: MapOf(Type.String()),
    error: Type.Optional(Type.String()),
    overdue: Type.Optional(
      Type.Boolean({ description: "the worker gave the job up because it passed the time it may take" }),
    ),
    device: Type.Optional(
      Type.Object(
        {
          name: Type.String(),
          memory_mib: Type.Integer({ description: "the card's total memory, not what the job used" }),
        },
        { ...closed, description: "the GPU the worker ran the job on; absent when it used none or cannot tell" },
      ),
    ),
    gpu_samples: Type.Optional(
      Type.Array(GpuSample, {
        description:
          "what the GPU did while the job ran, one sample per second; a rented batch's utilisation record is made from them",
      }),
    ),
  },
  { ...closed, title: "Job result", description: "result.json: what a worker returns for a job" },
);
