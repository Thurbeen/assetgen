import { readFileSync } from "node:fs";
import { FinalModel, KleinModel } from "../workers/klein/schema.ts";
import Type, { type Static } from "typebox";
import { parse } from "../contract.ts";
import { Pipeline } from "../schema/pipeline.ts";

const closed = { additionalProperties: false } as const;
const length = Type.Integer({ minimum: 16 });
const text = Type.String({ minLength: 1 });

export const SIDES = ["back", "left", "right", "top"] as const;
export const Side = Type.Enum(SIDES);
export type Side = Static<typeof Side>;
export type View = "front" | Side;

const sideList = (description: string) => Type.Array(Side, { uniqueItems: true, description });

export const Body = Type.Enum(["humanoid", "creature", "rider", "object"], {
  description:
    "humanoid: two arms and two legs; creature: any other body with limbs; rider: a humanoid on a mount, two parts with a skeleton each; object: no limbs",
});

export type Body = Static<typeof Body>;

export const Background = Type.Enum(["field", "dark", "full-bleed", "composed"], {
  description:
    "field (the default): the project's framing; dark: one subject on a plain black field; full-bleed: a tileable texture edge to edge; composed: a full design with its own background",
});

export const Kind = Type.Object(
  {
    body: Body,
    animated: Type.Optional(
      Type.Boolean({
        description: "the asset gets a skeleton: its source image and every view show the neutral rig-ready pose",
      }),
    ),
    views: sideList("the views drawn after the front, which is the concept itself"),
    square: Type.Optional(Type.Boolean({ description: "drawn on a square canvas of canvas.square_side" })),
    flat: Type.Optional(
      Type.Boolean({
        description:
          "a flat 2D image such as an icon: drawn from the front only, flat, centred unless its background has no field",
      }),
    ),
    background: Type.Optional(Background),
  },
  closed,
);

export const ProjectConfig = Type.Object(
  {
    $schema: Type.Optional(Type.String()),
    name: text,
    canvas: Type.Object(
      { width: length, height: length, square_side: length, steps: Type.Integer({ minimum: 1 }) },
      closed,
    ),
    style: Type.Object(
      {
        concept: Type.String({ description: "the style and palette added after an asset's prompt for its concept" }),
        edit: Type.String({ description: "put before an asset's prompt when its concept is redrawn from a reference" }),
      },
      closed,
    ),
    framing: Type.String({
      description: "background, light and margin, added to the concept and every view; shadows go in shadow",
    }),
    shadow: Type.Optional(
      Type.Enum(["none", "ground"], {
        description:
          "none (the default): no cast shadow on the ground, only the subject's own shading; ground: a soft shadow under it",
      }),
    ),
    consistency: Type.Optional(
      Type.String({ description: "what else stays the same between views, added after the generic rule" }),
    ),
    front_phrases: Type.Array(text, {
      description: "phrases of a prompt that ask for the front view, dropped from the prompts of the other views",
    }),
    facing_redraws: Type.Integer({ minimum: 0 }),
    designs: Type.Optional(
      Type.Integer({
        minimum: 1,
        description: "the preview designs drawn per asset for gate 1, where the user picks one; 3 when absent",
      }),
    ),
    pose: Type.Object(
      { humanoid: Type.Enum(["A", "T"], { description: "the rig-ready pose of an animated humanoid" }) },
      closed,
    ),
    kinds: Type.Record(Type.String({ pattern: "^[a-z0-9][a-z0-9_-]*$" }), Kind, {
      description: "every asset kind of the project; an asset of a kind not named is refused",
    }),
    assets: Type.Optional(
      Type.Record(
        Type.String(),
        Type.Object(
          {
            views: Type.Optional(sideList("replaces the views of the asset's kind")),
            body: Type.Optional(Body),
            rig_pose: Type.Optional(
              Type.Array(Type.Enum(["front", ...SIDES]), {
                uniqueItems: true,
                description:
                  "the views redrawn from the approved concept for the 3D step; an animated asset gets all its views by default",
              }),
            ),
            background: Type.Optional(Background),
            reason: Type.Optional(text),
          },
          closed,
        ),
        { description: "views, body or rig-pose images of one asset that differ from its kind's" },
      ),
    ),
    view_wording: Type.Optional(
      Type.Partial(Type.Object({ back: text, left: text, right: text, top: text }, closed), {
        description: "replaces the generic prompt of a view; the meaning the review checks stays the generic one",
      }),
    ),
    steps: Type.Optional(
      Type.Object(
        {
          labels: Type.Optional(Type.Record(Type.String(), text)),
          gates: Type.Optional(Type.Record(Type.String(), text)),
          order: Type.Optional(Type.Array(Type.String())),
        },
        { ...closed, description: "how the dashboard names and orders the steps of a run" },
      ),
    ),
    pipeline: Type.Optional(
      Type.Object(Pipeline.properties, {
        additionalProperties: false,
        description: "ignored by every run; only the Pipeline and Settings pages still show it",
      }),
    ),
    dense: Type.Optional(
      Type.Object(
        {
          leave_full_mesh: Type.Optional(
            Type.Boolean({
              description:
                "full_mesh.glb of a dense shape is counted on the rented machine and lost with it, not brought home; false when absent",
            }),
          ),
        },
        { ...closed, description: "what the dense shape batches bring home" },
      ),
    ),
    workflow: Type.Optional(
      Type.Object(
        {
          lanes: Type.Optional(
            Type.Array(
              Type.Object(
                {
                  id: Type.String({ pattern: "^[a-z0-9][a-z0-9_-]*$" }),
                  label: text,
                  place: Type.Enum(["home", "rented", "cpu"], { description: "where the lane's stages run" }),
                  stages: Type.Array(Type.String(), { description: "the batch stages that belong to the lane" }),
                },
                closed,
              ),
              { description: "ignored by every run; the page columns, instead of the default ones" },
            ),
          ),
          models: Type.Optional(
            Type.Object(
              {
                previews: Type.Optional(KleinModel),
                "batch-a": Type.Optional(KleinModel),
                final: Type.Optional(FinalModel),
              },
              {
                ...closed,
                description:
                  "the image model each drawing stage uses; previews default to klein-4b, batch A to klein-base-4b, final images to flux-3-image-klein",
              },
            ),
          ),
          gates: Type.Optional(
            Type.Array(
              Type.Object(
                {
                  id: Type.String({ pattern: "^[a-z0-9][a-z0-9_-]*$" }),
                  label: text,
                  stages: Type.Array(Type.String(), {
                    description: "the stages whose owner approval is this gate",
                  }),
                },
                closed,
              ),
              { description: "ignored by every run; the page gates, instead of the default ones" },
            ),
          ),
        },
        {
          ...closed,
          description: "the stages and user gates of a project without `pipeline`, which become its recipe",
        },
      ),
    ),
  },
  {
    ...closed,
    title: "Project config",
    description:
      "one project's kinds, views, pose, style and sizes; kept outside the repository unless it is an example",
  },
);
export type ProjectConfig = Static<typeof ProjectConfig>;
export type Kind = Static<typeof Kind>;

export const parseProject = (path: string): ProjectConfig =>
  parse(ProjectConfig, JSON.parse(readFileSync(path, "utf8")), path);
