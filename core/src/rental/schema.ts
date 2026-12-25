import Type, { type Static } from "typebox";
import { MapOf, Name, NAME_PATTERN, Timestamp, Version } from "../schema/common.ts";
import type { GpuSample as GpuSampleSchema } from "../schema/store-v2.ts";
import { SecretName } from "./secrets.ts";

const closed = { additionalProperties: false } as const;

const Seconds = Type.Number({ minimum: 0 });
const Usd = Type.Number({ minimum: 0 });

export const Cloud = Type.Enum(["SECURE", "COMMUNITY"], {
  description: "the provider's cloud tier; the provider's own default when absent",
});

export const RentalSpec = Type.Object(
  {
    image: Type.String({ minLength: 1, description: "the worker's container image as the provider pulls it" }),
    gpu_type: Type.String({
      minLength: 1,
      description: "the provider's id of the GPU type, such as NVIDIA GeForce RTX 4090",
    }),
    gpu_count: Type.Optional(Type.Integer({ minimum: 1, description: "GPUs on the instance; 1 when absent" })),
    port: Type.Integer({
      minimum: 1,
      maximum: 65535,
      description: "the port the worker's job endpoint listens on inside the instance",
    }),
    startup_seconds: Type.Unsafe<number>({
      ...Seconds,
      description: "the estimate of the seconds from creation to the first job, for the projected cost",
    }),
    seconds_per_job: Type.Unsafe<number>({
      ...Seconds,
      description: "the estimate of the seconds one job takes, for the projected cost",
    }),
    max_job_seconds: Type.Optional(
      Type.Unsafe<number>({
        ...Seconds,
        description:
          "the longest one job may take on the instance, the load of the model by the first one included; past it the instance is deleted and the next run tries the job again; no limit when absent",
      }),
    ),
    price_per_hour: Type.Optional(
      Type.Unsafe<number>({
        ...Usd,
        description:
          "the listed price of one GPU when the batch was built, in USD per hour, for the projected cost of a dry run when rentals.prices has none; a run asks the provider",
      }),
    ),
    fallback_gpus: Type.Optional(
      Type.Array(
        Type.Object(
          { gpu_type: Type.String({ minLength: 1 }), price_per_hour: Type.Optional(Type.Unsafe<number>(Usd)) },
          closed,
        ),
        {
          minItems: 1,
          description:
            "other GPU types that run the worker, asked for in this order when the provider has none of gpu_type; one that costs more than a limit allows is passed over",
        },
      ),
    ),
    max_price_per_hour: Type.Optional(
      Type.Unsafe<number>({
        ...Usd,
        description: "the most one GPU may cost, in USD per hour; a type above it is passed over",
      }),
    ),
    max_cost: Type.Optional(
      Type.Number({
        exclusiveMinimum: 0,
        description:
          "the most this worker's instances may cost for the batch, in USD, over every run of it; only the ceilings of the store and the account apply when absent",
      }),
    ),
    command: Type.Optional(
      Type.Array(Type.String(), {
        minItems: 1,
        description: "the command the container starts with; the image's own when absent",
      }),
    ),
    min_ram_gb: Type.Optional(
      Type.Integer({ minimum: 1, description: "the least system memory of the instance; any when absent" }),
    ),
    min_cuda: Type.Optional(
      Type.String({
        pattern: "^\\d+\\.\\d+$",
        description: "the least CUDA version of the host's driver, as major.minor; any when absent",
      }),
    ),
    secrets: Type.Optional(
      Type.Record(Type.String({ pattern: "^[A-Z][A-Z0-9_]*$" }), SecretName, {
        description:
          "environment variables of the instance whose values are read from the OS keychain when it is rented and passed as secrets of the provider; the batch holds only their names",
      }),
    ),
    disk_gb: Type.Optional(Type.Integer({ minimum: 1 })),
    cloud: Type.Optional(Cloud),
    volume: Type.Optional(
      Type.Object(
        { id: Type.String({ minLength: 1 }), path: Type.String({ minLength: 1 }) },
        { ...closed, description: "the network volume that holds the model weights and where it is mounted" },
      ),
    ),
    env: Type.Optional(MapOf(Type.String())),
    poll_ms: Type.Optional(Type.Integer({ minimum: 1 })),
  },
  { ...closed, description: "how a worker runs on a rented GPU; a stage placed rented needs it" },
);

export const RentalAccountId = Type.String({
  pattern: NAME_PATTERN,
  description: "the id of an account in rentals.accounts; any account when absent",
});

export const RentalAccount = Type.Object(
  {
    id: Name,
    provider: Type.String({ minLength: 1, description: "the id of a registered provider adapter, such as runpod" }),
    label: Type.String({ description: "the name a person sees" }),
    baseUrl: Type.Optional(Type.String({ description: "the provider's API; the adapter's published URL when absent" })),
    ceiling: Type.Optional(
      Type.Number({
        exclusiveMinimum: 0,
        description: "the most this account may spend, in USD; only the store ceiling applies when absent",
      }),
    ),
    enabled: Type.Boolean({ description: "false: no instance is created in this account" }),
  },
  { ...closed, description: "one account of a GPU provider; its key is in the OS keychain" },
);

const RentalSettings = Type.Object(
  {
    enabled: Type.Optional(Type.Boolean({ description: "false when absent: nothing is rented" })),
    ceiling: Type.Optional(
      Type.Number({
        exclusiveMinimum: 0,
        description:
          "the most this store may spend on rented instances, in USD; no default, and no instance is created without it",
      }),
    ),
    agentCap: Type.Optional(
      Type.Number({
        minimum: 0,
        description:
          "the most a machine that an agent's run asks for may be projected to cost, in USD, checked before every request for one; 0 when absent, so an agent never starts a rental on its own; local runs are never capped",
      }),
    ),
    minComputeShare: Type.Optional(
      Type.Number({
        minimum: 0,
        maximum: 1,
        description:
          "a batch whose compute share of its billed seconds is under this opens a finding; no finding is opened when absent",
      }),
    ),
    idleWindowSeconds: Type.Optional(
      Type.Unsafe<number>({
        ...Seconds,
        description: "how long an instance with an empty queue is kept; 0 when absent",
      }),
    ),
    startTimeoutSeconds: Type.Optional(
      Type.Unsafe<number>({
        ...Seconds,
        description: "how long a new instance may take to answer before it is deleted; 600 when absent",
      }),
    ),
    gpuWaitSeconds: Type.Optional(
      Type.Unsafe<number>({
        ...Seconds,
        maximum: 604800,
        description:
          "the longest a run started on the dashboard, or with --wait-for-gpu, waits for a GPU type the provider has none of; 43200 when absent",
      }),
    ),
    gpuRetrySeconds: Type.Optional(
      Type.Unsafe<number>({
        ...Seconds,
        description: "how long such a run pauses before it asks the provider again; 60 when absent",
      }),
    ),
    maxInstanceSeconds: Type.Optional(
      Type.Unsafe<number>({
        ...Seconds,
        description:
          "the most seconds an instance may exist; 14400 when absent. The provider is told to stop it then, the runner deletes it, and so does the watchdog",
      }),
    ),
    pollMs: Type.Optional(
      Type.Integer({
        minimum: 1,
        description: "how often a starting instance is asked for its state; 1000 when absent",
      }),
    ),
    baseUrl: Type.Optional(
      Type.String({
        description:
          "the provider's API; RunPod's published URL when absent and rentals are enabled, and nothing at all while they are disabled",
      }),
    ),
    prices: Type.Optional(
      MapOf(Usd, { description: "the price table of a dry run: USD per hour for one GPU, by GPU type id" }),
    ),
    accounts: Type.Optional(
      Type.Array(RentalAccount, {
        description: "the provider accounts instances may be rented in; one RunPod account with id runpod when absent",
      }),
    ),
    order: Type.Optional(
      Type.Array(Name, {
        description: "the account ids in the order they are asked; accounts it leaves out are asked after, as listed",
      }),
    ),
  },
  closed,
);

export const Settings = Type.Object(
  {
    version: Type.Unsafe<2 | 3>({ type: "integer", enum: [2, 3] }),
    rentals: Type.Optional(RentalSettings),
  },
  {
    ...closed,
    title: "Settings",
    description: "_pipeline/settings.json: what the owner sets for a store; absent means every default",
  },
);

export const Split = Type.Object(
  { startup: Seconds, model_load: Seconds, compute: Seconds, waiting: Seconds, idle: Seconds },
  { ...closed, description: "billed seconds by what the instance was doing; the five add up to the billed seconds" },
);

export const InstanceEnd = Type.Enum([
  "drained",
  "interrupted",
  "refused",
  "start-timeout",
  "budget",
  "max-age",
  "stopped",
  "watchdog",
]);

export const RentalInstance = Type.Object(
  {
    version: Version(2),
    name: Name,
    provider: Type.String({ minLength: 1, description: "the id of the provider adapter, such as runpod" }),
    account: Type.Optional(Name),
    id: Type.Union([Type.String(), Type.Null()], {
      description: "the provider's id; null until the provider answers the creation",
    }),
    batch: Name,
    round: Name,
    worker: Type.String(),
    stages: Type.Array(Name),
    gpu_type: Type.String(),
    gpu_count: Type.Integer({ minimum: 1 }),
    price_per_hour: Type.Unsafe<number>({
      ...Usd,
      description: "the listed price of the whole instance, in USD per hour",
    }),
    projected_seconds: Seconds,
    created_at: Timestamp,
    running_at: Type.Union([Timestamp, Type.Null()], { description: "when the worker first answered" }),
    deleted_at: Type.Union([Timestamp, Type.Null()], {
      description: "null while the instance may still exist: it is billed until this is set",
    }),
    secrets: Type.Optional(
      Type.Array(Type.String(), {
        description:
          "the names of the provider's secrets made for this instance and not deleted yet; never their values",
      }),
    ),
    stop_at: Type.Optional(
      Type.Unsafe<string>({
        ...Timestamp,
        description: "when the provider stops the instance by itself; it is not billed for compute after that",
      }),
    ),
    ended: Type.Optional(InstanceEnd),
    started_by: Type.Optional(
      Type.Union(
        [
          Type.Object({ kind: Type.Literal("person"), who: Type.String() }, closed),
          Type.Object({ kind: Type.Literal("agent"), name: Type.String() }, closed),
        ],
        {
          description: "who started the run that asked for the instance; absent on a record from before this was kept",
        },
      ),
    ),
    jobs: Type.Integer({ minimum: 0, description: "jobs that ran to a result on the instance" }),
    sampled: Type.Object(
      { model_load: Seconds, compute: Seconds, waiting: Seconds },
      { ...closed, description: "seconds from the GPU samples the worker reported" },
    ),
    transfers: Type.Optional(
      Type.Object(
        {
          files: Type.Integer({ minimum: 0 }),
          bytes: Type.Integer({ minimum: 0 }),
          retries: Type.Integer({
            minimum: 0,
            description:
              "inputs sent out and outputs brought back that arrived cut short or changed and were made again",
          }),
          seconds: Type.Optional(
            Type.Unsafe<number>({
              ...Seconds,
              description:
                "how long inputs were sent and outputs brought back, also while the card computed; absent on a record from before this was kept",
            }),
          ),
        },
        { ...closed, description: "the outputs brought back from the instance, each checked against its sha256" },
      ),
    ),
  },
  {
    ...closed,
    title: "Rented instance",
    description:
      "_pipeline/rentals/instances/<name>.json: one rented instance, written before it is created; spend is its seconds times its price",
  },
);

export const RentalBatch = Type.Object(
  {
    version: Version(2),
    batch: Name,
    instances: Type.Array(Name),
    jobs: Type.Integer({ minimum: 0 }),
    billed_seconds: Seconds,
    cost: Usd,
    split: Split,
    sending_seconds: Type.Optional(
      Type.Unsafe<number>({
        ...Seconds,
        description:
          "how long files moved to or from the instances, mostly beside the split's compute; absent on a record from before this was kept",
      }),
    ),
    compute_share: Type.Union([Type.Number({ minimum: 0, maximum: 1 }), Type.Null()], {
      description: "compute seconds over billed seconds; null when nothing was billed",
    }),
  },
  {
    ...closed,
    title: "Rented batch",
    description: "_pipeline/rentals/batches/<batch>.json: how the billed seconds of a batch's instances were used",
  },
);

export type RentalSpec = Static<typeof RentalSpec>;
export type RentalSettings = Static<typeof RentalSettings>;
export type RentalAccount = Static<typeof RentalAccount>;
export type Settings = Static<typeof Settings>;
export type Split = Static<typeof Split>;
export type RentalInstance = Static<typeof RentalInstance>;
export type RentalBatch = Static<typeof RentalBatch>;
export type Cloud = Static<typeof Cloud>;

export type GpuSample = Static<typeof GpuSampleSchema>;

export const RentalWait = Type.Object(
  {
    version: Version(2),
    batch: Name,
    worker: Type.String(),
    gpu_type: Type.String(),
    fallback_gpus: Type.Optional(Type.Array(Type.String())),
    since: Timestamp,
    until: Type.Optional(
      Type.Unsafe<string>({ ...Timestamp, description: "when the wait ends if no machine is free by then" }),
    ),
    attempts: Type.Integer({ minimum: 1 }),
    last_at: Timestamp,
    ended: Type.Optional(
      Type.String({ description: "why no machine was rented; absent while the run still waits for one" }),
    ),
    instance: Type.Optional(
      Type.String({ description: "the record of the last machine asked for; its cost and its end are there" }),
    ),
  },
  { ...closed, description: "a batch that has no rented machine: the wait for one, or why there is none" },
);
export type RentalWait = Static<typeof RentalWait>;
