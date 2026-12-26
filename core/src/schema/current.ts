import Type, { type Static } from "typebox";
import { Name, Timestamp, Version } from "./common.ts";

const closed = { additionalProperties: false } as const;

const VersionNumber = Type.Integer({ minimum: 1 });

export const KeptVersion = Type.Object(
  {
    version: VersionNumber,
    kept_at: Timestamp,
    kept_by: Type.String({
      minLength: 1,
      description: "who decided it: owner, or owner, through Fleet Task NAME, session NAME",
    }),
    session: Type.Optional(
      Type.String({
        minLength: 1,
        description:
          "the chat session the person said it in; absent: on the page, typed, or in a Fleet Task, where kept_by names it",
      }),
    ),
    was: Type.Integer({ minimum: 1, description: "the version that was current before" }),
  },
  closed,
);
export type KeptVersion = Static<typeof KeptVersion>;

export const CurrentVersions = Type.Object(
  { schema: Version(1), assets: Type.Record(Name, KeptVersion, closed) },
  {
    ...closed,
    title: "Current versions",
    description:
      "_pipeline/current.json: the version a person keeps as the current one of an asset; an asset with no entry follows its newest version that has a result",
  },
);
export type CurrentVersions = Static<typeof CurrentVersions>;
