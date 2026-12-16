import type { Static, TSchema } from "typebox";
import { parse } from "./contract.ts";
import { Approvals, BatchManifest, Coverage, ManifestV1, PaletteProposals } from "./schema/store-v1.ts";
import { Findings, Job, JobResult, Manifest, Reviews } from "./schema/store-v2.ts";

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
export type StageState = Manifest["rounds"][string]["stages"][string]["state"];

const SCHEMAS = {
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

export const SCHEMA_ID_BASE = "https://assetgen.invalid/schemas";

export function jsonSchemas(): Record<string, Record<string, unknown>> {
  return Object.fromEntries(
    Object.entries(SCHEMAS).map(([name, schema]) => [
      name,
      { $schema: "https://json-schema.org/draft/2020-12/schema", $id: `${SCHEMA_ID_BASE}/${name}.schema.json`, ...structuredClone(schema) },
    ]),
  );
}
