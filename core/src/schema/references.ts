import Type, { type Static } from "typebox";
import { NAME_PATTERN, Name, Sha256, StorePath, Timestamp, Version } from "./common.ts";

const closed = { additionalProperties: false } as const;

export const REFERENCE_KINDS = ["image", "gif", "asset", "text"] as const;
export const TAKES = ["palette", "shape", "material", "lighting", "motion"] as const;
export const REFERENCE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;

export const LIMITS = {
  title: 120,
  note: 2000,
  group: 80,
  source: 500,
  tag: 40,
  tags: 12,
  style: 600,
  rule: 200,
  rules: 12,
  colours: 12,
  colourName: 40,
  assetName: 80,
} as const;

export const Take = Type.Enum([...TAKES], { description: "what to take from the reference" });
export type Take = Static<typeof Take>;

const Still = Type.Object(
  { file: StorePath, sha256: Sha256 },
  { ...closed, description: "a PNG frame of the reference, made from its pixels only, in _pipeline/references/" },
);

const Picture = Type.Object(
  {
    file: StorePath,
    sha256: Sha256,
    type: Type.Enum([...REFERENCE_TYPES], { description: "read from the file's own bytes" }),
    bytes: Type.Integer({ minimum: 1 }),
    width: Type.Integer({ minimum: 1 }),
    height: Type.Integer({ minimum: 1 }),
    frames: Type.Integer({ minimum: 1 }),
    stills: Type.Array(Still, {
      minItems: 1,
      description: "the most representative frame first; the image model is given these, never the original",
    }),
  },
  { ...closed, description: "the original file, kept as it came, and its stills; absent on a text entry" },
);
export type Picture = Static<typeof Picture>;

export const Reference = Type.Object(
  {
    id: Type.String({ pattern: "^[0-9a-f]{12}$" }),
    title: Type.String({ minLength: 1, maxLength: LIMITS.title }),
    kind: Type.Enum([...REFERENCE_KINDS], {
      description:
        "image: a still; gif: an animated image; asset: a picture of an asset of this store; text: an idea in words",
    }),
    state: Type.Enum(["draft", "ready"], {
      description:
        "only a ready entry feeds a direction or an asset created from ideas; final queue refuses the id of a draft as a picture, but does not check whether a picture file is one",
    }),
    group: Type.String({ maxLength: LIMITS.group, description: "the idea it belongs to; empty when it stands alone" }),
    tags: Type.Array(Type.String({ minLength: 1, maxLength: LIMITS.tag }), {
      maxItems: LIMITS.tags,
      uniqueItems: true,
    }),
    takes: Type.Array(Take, { uniqueItems: true }),
    note: Type.String({
      maxLength: LIMITS.note,
      description: "what to take from the picture, or the idea itself on a text entry",
    }),
    source: Type.String({ maxLength: LIMITS.source, description: "where it comes from: a link, a person, an asset" }),
    picture: Type.Optional(Picture),
    pinned: Type.Boolean({ description: "one of the few that lead the direction; a ready picture only" }),
    added_at: Timestamp,
    added_by: Type.String(),
  },
  closed,
);
export type Reference = Static<typeof Reference>;

const text = Type.String();

export const ReferenceEdit = Type.Partial(
  Type.Object(
    {
      title: text,
      group: text,
      tags: Type.Array(text),
      takes: Type.Array(Take),
      note: text,
      source: text,
      state: Type.Enum(["draft", "ready"]),
      pinned: Type.Boolean(),
    },
    closed,
  ),
);
export type ReferenceEdit = Static<typeof ReferenceEdit>;

export const SUBJECT_POSES = ["two-legs", "four-legs", "as-drawn"] as const;
export const SubjectPose = Type.Enum([...SUBJECT_POSES], {
  description:
    "how an animated asset with a subject stands: a rest pose to rig from, on two or on four legs, or the pose its subject has",
});
export type SubjectPose = Static<typeof SubjectPose>;

export const NewAsset = Type.Object(
  {
    id: Type.String({ maxLength: LIMITS.assetName }),
    kind: text,
    prompt: text,
    entries: Type.Optional(Type.Array(text)),
    subject: Type.Optional(text),
    pose: Type.Optional(SubjectPose),
    seed: Type.Optional(Type.Integer({ minimum: 0 })),
    designs: Type.Optional(Type.Integer({ minimum: 1 })),
  },
  closed,
);
export type NewAsset = Static<typeof NewAsset>;

const SUBJECT = "id of the one idea whose picture gives the form and the colours; the other pictures are style";

const rowFields = {
  name: Type.String({
    pattern: NAME_PATTERN,
    maxLength: LIMITS.assetName,
    description: "the asset's name once created",
  }),
  kind: Type.String({ minLength: 1 }),
  prompt: Type.String({ maxLength: LIMITS.note, description: "what the asset is" }),
  entries: Type.Array(Name, {
    uniqueItems: true,
    description: "ids of the ideas it is drawn from; creating it needs them ready",
  }),
  subject: Type.Optional(Type.String({ pattern: NAME_PATTERN, description: SUBJECT })),
  pose: Type.Optional(SubjectPose),
  ends_as: Type.Optional(
    Type.Enum(["2d", "3d"], { description: "whether the wanted asset ends as a 2D image or as a 3D model" }),
  ),
  family: Type.Optional(
    Type.String({ maxLength: LIMITS.group, description: "what it belongs with, for a wanted asset that has no idea" }),
  ),
};
export const ProposedRow = Type.Object(rowFields, closed);
export type ProposedRow = Static<typeof ProposedRow>;

export const ProposalEdit = Type.Partial(
  Type.Object(
    {
      ...rowFields,
      subject: Type.String({ pattern: `^$|${NAME_PATTERN}`, description: `${SUBJECT}; empty for none` }),
      state: Type.Enum(["proposed", "dismissed"]),
    },
    closed,
  ),
);
export type ProposalEdit = Static<typeof ProposalEdit>;

export const Proposal = Type.Object(
  {
    id: Name,
    state: Type.Enum(["proposed", "created", "dismissed"]),
    ...rowFields,
    from: Type.Optional(
      Type.String({ description: "the group or written idea it was proposed for, so it is not proposed twice" }),
    ),
    asset: Type.Optional(
      Type.String({
        description:
          "the asset created from it; a created row with an empty prompt only links an existing asset to its ideas",
      }),
    ),
    proposed_by: Type.String({ description: "who proposed the row, or who made the link" }),
    proposed_at: Timestamp,
  },
  closed,
);
export type Proposal = Static<typeof Proposal>;

export const AssetLink = Type.Object(
  { asset: Type.String({ minLength: 1 }), entries: Type.Array(Name, { minItems: 1 }) },
  closed,
);
export type AssetLink = Static<typeof AssetLink>;

export const Proposals = Type.Object(
  { version: Version(1), proposals: Type.Array(Proposal) },
  {
    ...closed,
    title: "Proposed assets",
    description:
      "_pipeline/proposals.json: the assets proposed from the ready ideas, which only a person creates, and the links from existing assets to ideas",
  },
);
export type Proposals = Static<typeof Proposals>;

export const References = Type.Object(
  { version: Version(1), entries: Type.Array(Reference) },
  {
    ...closed,
    title: "Reference library",
    description:
      "_pipeline/references.json: the drafts and ready images, GIFs, assets and written ideas that set a project's artistic direction",
  },
);
export type References = Static<typeof References>;

const NOT_BLANK = "\\S";
const Rules = Type.Array(Type.String({ pattern: NOT_BLANK, maxLength: LIMITS.rule }), { maxItems: LIMITS.rules });

export const DirectionRules = Type.Object(
  {
    style: Type.String({ pattern: NOT_BLANK, maxLength: LIMITS.style }),
    palette: Type.Array(
      Type.Object(
        {
          name: Type.String({ pattern: NOT_BLANK, maxLength: LIMITS.colourName }),
          hex: Type.String({ pattern: "^#[0-9a-f]{6}$" }),
        },
        closed,
      ),
      { maxItems: LIMITS.colours },
    ),
    do: Rules,
    dont: Rules,
  },
  closed,
);
export type DirectionRules = Static<typeof DirectionRules>;

export const DirectionVersion = Type.Object(
  {
    version: Type.Integer({ minimum: 1 }),
    state: Type.Enum(["proposed", "confirmed", "dismissed", "replaced"], {
      description: "replaced: a newer proposal came before anyone decided; the newest confirmed version is in force",
    }),
    rules: DirectionRules,
    references: Type.Array(Type.Object({ id: Name, sha256: Sha256 }, closed), {
      description: "the references pinned when it was proposed, in library order",
    }),
    proposed_by: Type.String(),
    proposed_at: Timestamp,
    decided_by: Type.Optional(Type.String()),
    decided_at: Type.Optional(Timestamp),
  },
  closed,
);
export type DirectionVersion = Static<typeof DirectionVersion>;

export const Directions = Type.Object(
  { version: Version(1), versions: Type.Array(DirectionVersion) },
  {
    ...closed,
    title: "Artistic direction",
    description:
      "_pipeline/direction.json: every proposed and confirmed direction; a confirmed one replaces the project config's style text",
  },
);
export type Directions = Static<typeof Directions>;
