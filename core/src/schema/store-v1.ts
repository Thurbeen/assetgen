import Type from "typebox";
import { FreeForm, HashedFiles, MapOf, Timestamp, Version } from "./common.ts";

const Stage = Type.Object({
  status: Type.String({ description: "the stage status its writer gives: pending, done or failed today" }),
  prompt: Type.Union([Type.String(), Type.Array(Type.String())]),
  seed: Type.Integer(),
  model: Type.String(),
  model_revision: Type.Union([Type.String(), Type.Null()]),
  params: FreeForm,
  metrics: FreeForm,
  assetgen_commit: Type.Union([Type.String(), Type.Null()]),
  files: HashedFiles,
});

const Round = Type.Object({
  label: Type.String(),
  user_prompt: Type.String(),
  profile: Type.String(),
  stages: MapOf(Stage),
});

export const ManifestV1 = Type.Object(
  {
    project: Type.String(),
    id: Type.String(),
    kind: Type.Union([Type.String(), Type.Null()]),
    rounds: MapOf(Round),
  },
  { title: "Asset manifest, version 1", description: "<asset>/manifest.json as a store's own scripts write it today" },
);

const Approval = Type.Object({
  asset: Type.String(),
  round: Type.String(),
  views: Type.Array(Type.String()),
  decision: Type.Enum(["approved", "comment"]),
  comment: Type.String(),
  view_comments: MapOf(Type.String()),
  at: Timestamp,
  text: Type.Optional(Type.String()),
  notified: Type.Optional(MapOf(Type.Boolean())),
  reopens: Type.Optional(Type.Array(Type.String())),
});

export const Approvals = Type.Object(
  { version: Version(1), entries: Type.Array(Approval) },
  {
    title: "Approvals",
    description: "_pipeline/approvals.json: a log where the latest entry of an asset and round wins",
  },
);

const CoverageRow = Type.Object({
  id: Type.String(),
  kind: Type.String(),
  status: Type.Enum(["covered", "partial", "missing"]),
  round: Type.Union([Type.String(), Type.Null()]),
  present: Type.Array(Type.String()),
  expected: Type.Optional(Type.Array(Type.String())),
  review: Type.Optional(Type.String()),
  approved_views: Type.Optional(Type.Array(Type.String())),
});

export const Coverage = Type.Object(
  {
    total: Type.Integer({ minimum: 0 }),
    covered: Type.Integer({ minimum: 0 }),
    partial: Type.Integer({ minimum: 0 }),
    missing: Type.Integer({ minimum: 0 }),
    rows: Type.Array(CoverageRow),
    review: Type.Optional(MapOf(Type.Integer({ minimum: 0 }))),
    exceptions: Type.Optional(Type.Array(Type.Object({ what: Type.String(), reason: Type.String() }))),
  },
  { title: "Coverage", description: "_pipeline/coverage.json: which inventory items have their images" },
);

const PaletteProposal = Type.Object({
  id: Type.String(),
  at: Timestamp,
  status: Type.String({ description: "proposed, sampled, accepted or rejected today" }),
  note: Type.String(),
  changes: Type.Array(MapOf(Type.String())),
  notified: Type.Optional(MapOf(Type.Boolean())),
});

export const PaletteProposals = Type.Object(
  { version: Version(1), proposals: Type.Array(PaletteProposal) },
  {
    title: "Palette proposals",
    description: "_pipeline/palette-proposals.json, written by the review dashboard, which is outside this package",
  },
);

const BatchAsset = Type.Object({
  id: Type.String(),
  kind: Type.String(),
  seed: Type.Integer(),
  description: Type.String(),
  views: Type.Optional(Type.Array(Type.String())),
});

export const BatchManifest = Type.Object(
  {
    round: Type.String(),
    profile: Type.String(),
    model: Type.String(),
    assets: Type.Array(BatchAsset),
    label: Type.Optional(Type.String()),
    palette: Type.Optional(Type.String()),
  },
  { title: "Batch manifest", description: "_pipeline/manifests/<name>.json: the assets one batch draws" },
);
