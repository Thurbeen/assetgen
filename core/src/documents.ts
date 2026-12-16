import type { Static, TSchema } from "typebox";
import { parse } from "./contract.ts";
import { Approvals, BatchManifest, Coverage, ManifestV1, PaletteProposals } from "./schema/store-v1.ts";
import { Batch, QueueEntry, RunnerEvent, StoreMarker } from "./runner/schema.ts";
import { HashedFiles, ImageDigest, Sha256, StorePath, Timestamp } from "./schema/common.ts";
import { Findings, Job, JobKey, JobResult, Manifest, Reviews, Tool } from "./schema/store-v2.ts";

export type ManifestV1 = Static<typeof ManifestV1>;
export type Manifest = Static<typeof Manifest>;
export type Approvals = Static<typeof Approvals>;
export type Approval = Approvals["entries"][number];
export type Coverage = Static<typeof Coverage>;
export type PaletteProposals = Static<typeof PaletteProposals>;
export type BatchManifest = Static<typeof BatchManifest>;
export type Reviews = Static<typeof Reviews>;
export type Findings = Static<typeof Findings>;
export type Job = Static<typeof Job>;
export type JobResult = Static<typeof JobResult>;
export type StageRecord = Manifest["rounds"][string]["stages"][string];
export type Review = Reviews["entries"][number];
export type StageState = Manifest["rounds"][string]["stages"][string]["state"];

export const SCHEMAS = {
  manifest: Manifest,
  "manifest-v1": ManifestV1,
  approvals: Approvals,
  reviews: Reviews,
  findings: Findings,
  coverage: Coverage,
  "palette-proposals": PaletteProposals,
  "batch-manifest": BatchManifest,
  job: Job,
  "job-result": JobResult,
  batch: Batch,
  "queue-entry": QueueEntry,
  event: RunnerEvent,
  store: StoreMarker,
} satisfies Record<string, TSchema>;

const parser =
  <Schema extends TSchema>(schema: Schema) =>
  (value: unknown, source: string) =>
    parse(schema, value, source);

export const parseManifestV1 = parser(ManifestV1);
export const parseManifestV2 = parser(Manifest);
export const parseApprovals = parser(Approvals);
export const parseReviews = parser(Reviews);
export const parseFindings = parser(Findings);
export const parseCoverage = parser(Coverage);
export const parsePaletteProposals = parser(PaletteProposals);
export const parseBatchManifest = parser(BatchManifest);
export const parseJob = parser(Job);
export const parseJobResult = parser(JobResult);
export const parseBatch = parser(Batch);
export const parseQueueEntry = parser(QueueEntry);
export const parseRunnerEvent = parser(RunnerEvent);
export const parseStoreMarker = parser(StoreMarker);

export const SCHEMA_ID_BASE = "https://assetgen.invalid/schemas";

const COMMON = "common";

const SHARED: Record<string, TSchema> = { sha256: Sha256, job_key: JobKey, image_digest: ImageDigest, store_path: StorePath, timestamp: Timestamp, hashed_files: HashedFiles, tool: Tool };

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
    ...Object.fromEntries(Object.entries(SCHEMAS).map(([name, schema]) => [name, { $schema: DRAFT, $id: schemaId(name), ...(withSharedRefs(structuredClone(schema)) as object) }])),
  };
}
