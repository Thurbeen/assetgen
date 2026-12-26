import Type, { type Static } from "typebox";
import { Name, Timestamp, Version } from "./common.ts";

const closed = { additionalProperties: false } as const;

export const RegenerateRequest = Type.Object(
  {
    id: Name,
    assets: Type.Array(Name, { minItems: 1 }),
    comment: Type.String({ minLength: 1, description: "what the person says is wrong, in their words" }),
    from: Type.Optional(Type.String({ description: "the first step to run again; absent: the first of the version" })),
    version: Type.Optional(
      Type.Integer({ minimum: 1, description: "the version to start from; absent: the current one" }),
    ),
    asked_at: Timestamp,
    asked_by: Type.String({ description: "the person who recorded it on the page" }),
    state: Type.Enum(["open", "done", "dismissed"]),
    batches: Type.Array(Name, { description: "the batches that answered it" }),
    reason: Type.Optional(Type.String({ description: "why it was dismissed" })),
  },
  closed,
);
export type RegenerateRequest = Static<typeof RegenerateRequest>;

export const RegenerateRequests = Type.Object(
  { version: Version(1), requests: Type.Array(RegenerateRequest) },
  {
    ...closed,
    title: "Regenerate requests",
    description:
      "_pipeline/regenerate-requests.json: what a person said is wrong with an asset, for an agent to turn into a new version; a request approves nothing",
  },
);
export type RegenerateRequests = Static<typeof RegenerateRequests>;
