import Type, { type Static } from "typebox";
import { Name, Timestamp, Version } from "./common.ts";

const closed = { additionalProperties: false } as const;

export const AttachedResult = Type.Object(
  {
    from: Type.String({ ...Name, description: "the asset the result was made under" }),
    version: Type.Integer({ minimum: 1, description: "its version there" }),
    reason: Type.String({ minLength: 1, description: "why the person attached it" }),
    attached_at: Timestamp,
    attached_by: Type.String({
      minLength: 1,
      description: "who decided it: owner, or owner, through session NAME or Fleet Task NAME, session NAME",
    }),
  },
  closed,
);
export type AttachedResult = Static<typeof AttachedResult>;

export const AttachedResults = Type.Object(
  { schema: Version(1), assets: Type.Record(Name, Type.Array(AttachedResult, { minItems: 1 }), closed) },
  {
    ...closed,
    title: "Attached results",
    description:
      "_pipeline/attached.json: the results made under another asset name that a person shows on the line of versions of an asset; each is a link, never an approval and never a current version",
  },
);
export type AttachedResults = Static<typeof AttachedResults>;
