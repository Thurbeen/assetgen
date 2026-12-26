import type { Static, TSchema } from "typebox";
import { parse } from "./contract.ts";
import { AdapterRegistry, Batch, QueueEntry, RunnerEvent, StoreMarker } from "./runner/schema.ts";
import { HashedFiles, ImageDigest, Sha256, StorePath, Timestamp } from "./schema/common.ts";
import { RentalBatch, RentalInstance, Settings } from "./rental/schema.ts";
import * as StoreV1 from "./schema/store-v1.ts";
import * as StoreV2 from "./schema/store-v2.ts";
import { ProjectConfig } from "./project/schema.ts";
import { Directions, Proposals, References } from "./schema/references.ts";
import { PipelineCarriedOver, PipelineVersions } from "./schema/pipeline.ts";
import { AttachedResults } from "./schema/attached.ts";
import { CurrentVersions } from "./schema/current.ts";
import { GoOns } from "./schema/go-on.ts";
import { ReviewNotes } from "./schema/review-notes.ts";
import { RegenerateRequests } from "./schema/regenerate.ts";
import { DenseParams } from "./workers/dense/schema.ts";
import { KleinParams } from "./workers/klein/schema.ts";

export type ManifestV1 = Static<typeof StoreV1.ManifestV1>;
export type Manifest = Static<typeof StoreV2.Manifest>;
export type Approvals = Static<typeof StoreV1.Approvals>;
export type Approval = Approvals["entries"][number];
export type Coverage = Static<typeof StoreV1.Coverage>;
export type PaletteProposals = Static<typeof StoreV1.PaletteProposals>;
export type BatchManifest = Static<typeof StoreV1.BatchManifest>;
export type Reviews = Static<typeof StoreV2.Reviews>;
export type Findings = Static<typeof StoreV2.Findings>;
export type Job = Static<typeof StoreV2.Job>;
export type JobResult = Static<typeof StoreV2.JobResult>;
export type Check = Static<typeof StoreV2.Check>;
export type Stop = Static<typeof StoreV2.Stop>;
export type GpuSample = Static<typeof StoreV2.GpuSample>;
export type Finding = Findings["findings"][number];
export type StageRecord = Manifest["rounds"][string]["stages"][string];
export type Review = Reviews["entries"][number];
export type StageState = Manifest["rounds"][string]["stages"][string]["state"];

export const SCHEMAS = {
  manifest: StoreV2.Manifest,
  "manifest-v1": StoreV1.ManifestV1,
  approvals: StoreV1.Approvals,
  reviews: StoreV2.Reviews,
  findings: StoreV2.Findings,
  coverage: StoreV1.Coverage,
  "palette-proposals": StoreV1.PaletteProposals,
  "batch-manifest": StoreV1.BatchManifest,
  job: StoreV2.Job,
  "job-result": StoreV2.JobResult,
  batch: Batch,
  "queue-entry": QueueEntry,
  event: RunnerEvent,
  store: StoreMarker,
  "klein-params": KleinParams,
  "dense-params": DenseParams,
  project: ProjectConfig,
  "pipeline-versions": PipelineVersions,
  "pipeline-carried-over": PipelineCarriedOver,
  settings: Settings,
  "rental-instance": RentalInstance,
  "rental-batch": RentalBatch,
  adapters: AdapterRegistry,
  references: References,
  direction: Directions,
  proposals: Proposals,
  "regenerate-requests": RegenerateRequests,
  current: CurrentVersions,
  attached: AttachedResults,
  "go-on": GoOns,
  "review-notes": ReviewNotes,
} satisfies Record<string, TSchema>;

const parser =
  <Schema extends TSchema>(schema: Schema) =>
  (value: unknown, source: string) =>
    parse(schema, value, source);

export const parseManifestV1 = parser(StoreV1.ManifestV1);
export const parseManifestV2 = parser(StoreV2.Manifest);
export const parseApprovals = parser(StoreV1.Approvals);
export const parseReviews = parser(StoreV2.Reviews);
export const parseFindings = parser(StoreV2.Findings);
export const parseCoverage = parser(StoreV1.Coverage);
export const parsePaletteProposals = parser(StoreV1.PaletteProposals);
export const parseBatchManifest = parser(StoreV1.BatchManifest);
export const parseJob = parser(StoreV2.Job);
export const parseJobResult = parser(StoreV2.JobResult);
export const parseBatch = parser(Batch);
export const parseQueueEntry = parser(QueueEntry);
export const parseRunnerEvent = parser(RunnerEvent);
export const parseStoreMarker = parser(StoreMarker);
export const parseAdapterRegistry = parser(AdapterRegistry);

export const SCHEMA_ID_BASE = "https://thurcast.invalid/schemas";

const COMMON = "common";

const SHARED: Record<string, TSchema> = {
  sha256: Sha256,
  job_key: StoreV2.JobKey,
  image_digest: ImageDigest,
  store_path: StorePath,
  timestamp: Timestamp,
  hashed_files: HashedFiles,
  tool: StoreV2.Tool,
};

const sharedNameOf = new Map(Object.entries(SHARED).map(([name, schema]) => [JSON.stringify(schema), name]));

function withSharedRefs(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(withSharedRefs);
  if (typeof node !== "object" || node === null) return node;
  const shared = sharedNameOf.get(JSON.stringify(node));
  if (shared) return { $ref: `${COMMON}.schema.json#/$defs/${shared}` };
  return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, withSharedRefs(value)]));
}

const DRAFT = "https://json-schema.org/draft/2020-12/schema";

const schemaId = (name: string) => `${SCHEMA_ID_BASE}/${name}.schema.json`;

export function jsonSchemas(): Record<string, Record<string, unknown>> {
  return {
    [COMMON]: { $schema: DRAFT, $id: schemaId(COMMON), title: "Shared types", $defs: structuredClone(SHARED) },
    ...Object.fromEntries(
      Object.entries(SCHEMAS).map(([name, schema]) => [
        name,
        { $schema: DRAFT, $id: schemaId(name), ...(withSharedRefs(structuredClone(schema)) as object) },
      ]),
    ),
  };
}
