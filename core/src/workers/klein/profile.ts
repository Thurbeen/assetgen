import { readFileSync } from "node:fs";
import Type, { type Static } from "typebox";
import { parse } from "../../contract.ts";

const closed = { additionalProperties: false };
const Side = Type.Enum(["back", "left", "right", "top"]);
const length = Type.Integer({ minimum: 16 });

export const KleinProfile = Type.Object(
  {
    width: length,
    height: length,
    square_side: length,
    square_kinds: Type.Array(Type.String(), { description: "the asset kinds drawn on a square canvas of square_side" }),
    steps: Type.Integer({ minimum: 1 }),
    style: Type.String({ description: "added after an asset's prompt for its concept" }),
    edit_style: Type.String({
      description: "put before an asset's prompt when its concept is redrawn from a reference",
    }),
    consistency: Type.String({ description: "added to every side prompt" }),
    sides: Type.Object(
      { back: Type.String(), left: Type.String(), right: Type.String(), top: Type.String() },
      { ...closed, description: "the prompt of each side" },
    ),
    views_of_kind: Type.Record(Type.String(), Type.Array(Side), {
      description: "the sides drawn for each asset kind; a kind not named has no views",
    }),
    front_phrases: Type.Array(Type.String({ minLength: 1 }), {
      description: "phrases of a prompt that ask for the front view, dropped from the prompts of the other sides",
    }),
    facing_redraws: Type.Integer({ minimum: 0 }),
  },
  {
    ...closed,
    title: "Klein profile",
    description:
      "a project's sizes, style, side prompts and view sets for the klein stages, kept outside the repository",
  },
);
export type KleinProfile = Static<typeof KleinProfile>;
export type Side = Static<typeof Side>;

export const readKleinProfile = (path: string): KleinProfile =>
  parse(KleinProfile, JSON.parse(readFileSync(path, "utf8")), path);
