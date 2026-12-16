import type { Static, TSchema } from "typebox";
import { parse } from "./contract.ts";
import * as StoreV1 from "./schema/store-v1.ts";
import * as StoreV2 from "./schema/store-v2.ts";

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
export type StageState = Manifest["rounds"][string]["stages"][string]["state"];

const SCHEMAS = {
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

export const SCHEMA_ID_BASE = "https://assetgen.invalid/schemas";

export function jsonSchemas(): Record<string, Record<string, unknown>> {
  return Object.fromEntries(
    Object.entries(SCHEMAS).map(([name, schema]) => [
      name,
      {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        $id: `${SCHEMA_ID_BASE}/${name}.schema.json`,
        ...structuredClone(schema),
      },
    ]),
  );
}
