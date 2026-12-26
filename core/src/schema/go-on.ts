import Type, { type Static } from "typebox";
import { HashedFiles, Name, Timestamp, Version } from "./common.ts";

const closed = { additionalProperties: false } as const;

export const GoOn = Type.Object(
  {
    asset: Name,
    round: Type.String(),
    stage: Type.String(),
    outputs: Type.Unsafe<Record<string, string>>({
      ...HashedFiles,
      description: "the files of the picture, each with its sha256; another picture is not covered by this entry",
    }),
    words: Type.String({ minLength: 1, description: "what the person said, in their words" }),
    by: Type.String({ minLength: 1, description: "who decided it: owner, or owner, through session NAME" }),
    at: Timestamp,
  },
  closed,
);
export type GoOn = Static<typeof GoOn>;

export const GoOns = Type.Object(
  { version: Version(1), entries: Type.Array(GoOn) },
  {
    ...closed,
    title: "Pictures to go on with",
    description:
      "_pipeline/go-on.json: the waiting pictures a person said to make the 3D model from before they decide on them; an entry approves nothing",
  },
);
export type GoOns = Static<typeof GoOns>;
