import Type, { type Static } from "typebox";
import { Timestamp, Version } from "./common.ts";
import { Review } from "./store-v2.ts";

const closed = { additionalProperties: false } as const;

export const ReviewNote = Type.Object(
  {
    asset: Type.String(),
    round: Type.String(),
    stage: Type.String(),
    at: Timestamp,
    call: Type.Optional(
      Type.String({ description: "the id that every approval of one thurcast approve call shares; absent otherwise" }),
    ),
    words: Type.Optional(Type.String({ description: "what the person said in the chat, in their words" })),
    file_was_lost: Type.Optional(
      Type.Literal(true, {
        description: "a redo of a result whose file was already gone or changed: it counts whatever is on disk",
      }),
    ),
    copied: Type.Optional(
      Type.Array(Type.String(), {
        description:
          "the images that this approval of a call copies from the bulk folder into the store, by their path there",
      }),
    ),
    withdrawn: Type.Optional(
      Type.Object(
        { at: Timestamp, by: Type.String(), review: Review },
        { ...closed, description: "when and by whom the entry was undone, and the entry that left reviews.json" },
      ),
    ),
  },
  closed,
);
export type ReviewNote = Static<typeof ReviewNote>;

export const ReviewNotes = Type.Object(
  { version: Version(1), notes: Type.Array(ReviewNote) },
  {
    ...closed,
    title: "Notes on stage approvals",
    description:
      "_pipeline/review-notes.json: what is known about an entry of reviews.json beyond its own fields, found by asset, round, stage and time; an entry that was undone is only here",
  },
);
export type ReviewNotes = Static<typeof ReviewNotes>;
