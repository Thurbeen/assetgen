import Type from "typebox";
import { FreeForm, HashedFiles, ImageDigest, Sha256, StorePath, Timestamp } from "./common.ts";

const closed = { additionalProperties: false } as const;

export const StageState = Type.Enum(["queued", "running", "produced", "checked", "qa-passed", "approved", "redo"]);

const Tool = Type.Object({ name: Type.String(), version: Type.String() }, closed);

const WorkerImage = Type.Union([ImageDigest, Type.Null()], { description: "null for a stage that runs in the core's own process" });

const Provenance = Type.Object(
  {
    model_revision: Type.Union([Type.String(), Type.Null()]),
    tool_versions: Type.Record(Type.String(), Type.String()),
    seed: Type.Union([Type.Integer(), Type.Null()]),
    assetgen_commit: Type.String(),
  },
  closed,
);

const Stage = Type.Object(
  {
    state: StageState,
    job_key: Sha256,
    inputs: Type.Record(Type.String(), Sha256, { description: "input files by name, each named by its sha256" }),
    params: FreeForm,
    tool: Tool,
    image: WorkerImage,
    outputs: HashedFiles,
    metrics: FreeForm,
    provenance: Provenance,
  },
  closed,
);

const Round = Type.Object(
  {
    created_at: Timestamp,
    label: Type.Optional(Type.String()),
    redo_of: Type.Optional(Type.String({ description: "the round this one redraws" })),
    comment: Type.Optional(Type.String({ description: "the redo comment this round answers" })),
    stages: Type.Record(Type.String(), Stage),
  },
  closed,
);

export const Manifest = Type.Object(
  {
    version: Type.Literal(2),
    project: Type.String(),
    id: Type.String(),
    kind: Type.String(),
    rounds: Type.Record(Type.String(), Round, { description: "rounds by name; a round is never rewritten once its outputs are produced" }),
  },
  { ...closed, title: "Asset manifest", description: "<asset>/manifest.json, store contract version 2" },
);

const Review = Type.Object(
  {
    asset: Type.String(),
    round: Type.String(),
    stage: Type.String(),
    decision: Type.Enum(["approved", "redo"]),
    comment: Type.String(),
    outputs: Type.Record(StorePath, Sha256, { additionalProperties: false, description: "the output hashes the decision is tied to; it is void once one changes" }),
    by: Type.String(),
    at: Timestamp,
  },
  closed,
);

export const Reviews = Type.Object(
  { version: Type.Literal(2), entries: Type.Array(Review) },
  { ...closed, title: "Stage approvals", description: "approvals and redo requests per stage, store contract version 2; the latest entry of an asset, round and stage wins" },
);

const Finding = Type.Object(
  {
    id: Type.String(),
    asset: Type.String(),
    round: Type.String(),
    stage: Type.String(),
    source: Type.Enum(["check", "qa", "person"]),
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
  { version: Type.Literal(2), findings: Type.Array(Finding) },
  { ...closed, title: "QA findings", description: "findings opened by a failed check, a QA agent or a person" },
);

const JobInput = Type.Object({ path: StorePath, sha256: Sha256 }, closed);

export const Job = Type.Object(
  {
    version: Type.Literal(2),
    job_key: Sha256,
    asset: Type.String(),
    round: Type.String(),
    stage: Type.String(),
    inputs: Type.Record(Type.String(), JobInput),
    params: FreeForm,
    tool: Tool,
    image: WorkerImage,
    seed: Type.Union([Type.Integer(), Type.Null()]),
    assetgen_commit: Type.String(),
    output_dir: StorePath,
  },
  { ...closed, title: "Job", description: "job.json: what a worker receives for one stage of one asset" },
);

export const JobResult = Type.Object(
  {
    version: Type.Literal(2),
    job_key: Sha256,
    status: Type.Enum(["ok", "failed"]),
    outputs: HashedFiles,
    metrics: FreeForm,
    model_revision: Type.Union([Type.String(), Type.Null()]),
    tool_versions: Type.Record(Type.String(), Type.String()),
    error: Type.Optional(Type.String()),
  },
  { ...closed, title: "Job result", description: "what a worker returns for a job" },
);
