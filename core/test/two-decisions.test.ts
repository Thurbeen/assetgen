import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Manifest, StageRecord } from "../src/documents.ts";
import {
  coveringVersion,
  isAPlainPicture,
  isCoveredInItsVersion,
  modelOf,
  modelThatAsks,
  pictureOf,
  resultIn3d,
} from "../src/two-decisions.ts";
import { versionsOf } from "../src/versions.ts";

const hash = (name: string) => Buffer.from(name.padEnd(32, "-").slice(0, 32)).toString("hex");

type Made = {
  stage: string;
  files: string[];
  from?: string[];
  state?: StageRecord["state"];
  params?: object;
  tool?: string;
};

function manifest(rounds: Record<string, Made[]>): Manifest {
  let minute = 0;
  return {
    version: 2,
    project: "Fixture",
    id: "lantern",
    kind: "prop",
    rounds: Object.fromEntries(
      Object.entries(rounds).map(([round, steps]) => [
        round,
        {
          created_at: new Date(Date.UTC(2026, 0, 1, 0, minute++)).toISOString(),
          stages: Object.fromEntries(
            steps.map(({ stage, files, from = [], state = "checked", params = {}, tool = "fake" }) => [
              stage,
              {
                state,
                job_key: hash(`${stage}-${round}`),
                inputs: Object.fromEntries(from.map((file) => [file.replace(/\/[^/]+\//, "/"), hash(file)])),
                params,
                tool: { name: tool, version: "1" },
                image: null,
                outputs: Object.fromEntries(
                  files.map((file) => [`${stage}/${round}/${file}`, hash(`${stage}/${round}/${file}`)]),
                ),
                metrics: {},
                provenance: { model_revision: null, tool_versions: {}, seed: null, assetgen_commit: "" },
                run: { batch: round, started_at: new Date(Date.UTC(2026, 0, 1, 0, minute++)).toISOString() },
              },
            ]),
          ),
        },
      ]),
    ),
  } as unknown as Manifest;
}

const wholeLine = (round: string): Made[] => [
  { stage: "concept", files: ["concept.png"] },
  { stage: "views", files: ["concept_back.png"], from: [`concept/${round}/concept.png`] },
  { stage: "cutout", files: ["seed-1.cutout.png", "seed-2.cutout.png"], from: [`concept/${round}/concept.png`] },
  { stage: "shape", files: ["try-1.glb", "try-2.glb"], from: [`cutout/${round}/seed-1.cutout.png`] },
  { stage: "winner", files: ["scores.json", "view-front.png"], from: [`shape/${round}/try-1.glb`] },
  { stage: "texture", files: ["textured.glb"], from: [`shape/${round}/try-1.glb`] },
  { stage: "game", files: ["game.glb", "still.png"], from: [`texture/${round}/textured.glb`] },
];

const owner = () => "owner" as const;

describe("the two decisions of a version", () => {
  test("are its picture and its last model, and no step between them", () => {
    const [version] = versionsOf(manifest({ r1: wholeLine("r1") }));
    assert.ok(version);

    assert.equal(pictureOf(version, owner)?.stage, "concept");
    assert.equal(modelOf(version)?.stage, "game");
  });

  test("a final image drawn after the concept is the picture", () => {
    const [version] = versionsOf(
      manifest({
        r1: [
          { stage: "concept", files: ["concept.png"] },
          { stage: "final", files: ["final.png"], from: ["concept/r1/concept.png"] },
        ],
      }),
    );
    assert.ok(version);

    assert.equal(pictureOf(version, owner)?.stage, "final");
    assert.equal(modelOf(version), undefined);
  });

  test("several designs that wait come before a later picture", () => {
    const [version] = versionsOf(
      manifest({
        r1: [
          { stage: "preview", files: ["design-1.png", "design-2.png"] },
          { stage: "concept", files: ["concept.png"], from: ["preview/r1/design-1.png"] },
        ],
      }),
    );
    assert.ok(version);

    assert.equal(pictureOf(version, owner)?.stage, "preview");
  });

  test("a picture whose batch asks no approval is no decision", () => {
    const [version] = versionsOf(manifest({ r1: wholeLine("r1") }));
    assert.ok(version);

    assert.equal(
      pictureOf(version, () => "checks"),
      undefined,
    );
  });
});

test("views, a cutout, a mask, a winner, a model and an own step are between the two decisions", () => {
  const isThePictureKind = (made: Made) => {
    const step = versionsOf(manifest({ r1: [made] }))[0]?.steps[0];
    assert.ok(step);
    return isAPlainPicture(step.stage, step.record);
  };

  assert.ok(isThePictureKind({ stage: "concept", files: ["concept.png"] }));
  assert.ok(isThePictureKind({ stage: "final", files: ["final.png"] }));
  for (const between of [
    { stage: "views", files: ["concept_back.png"] },
    { stage: "cutout", files: ["seed-1.cutout.png"] },
    { stage: "badge-mask", files: ["concept.png"] },
    { stage: "winner", files: ["scores.json"] },
    { stage: "game", files: ["game.glb"] },
    { stage: "smooth", files: ["smooth.png"], params: { command: ["smooth"] } },
  ])
    assert.ok(!isThePictureKind(between), between.stage);
});

test("a model with only a check gate is not the 3D decision, and a later one does not hide the game model", () => {
  const dense = { stage: "alpha-seed-1", files: ["dense.glb"], from: ["concept/r1/concept.png"] };
  const line = wholeLine("r1").map((made) => (made.stage === "game" ? { ...made, state: "approved" as const } : made));
  const versions = versionsOf(manifest({ r1: [...line, dense] }));
  const [version] = versions;
  assert.ok(version);

  assert.equal(modelThatAsks(version, ({ stage }) => (stage === "game" ? "owner" : "checks"))?.stage, "game");
  assert.equal(
    modelThatAsks(version, () => "checks"),
    undefined,
  );
  assert.equal(resultIn3d(version, ({ stage }) => (stage === "game" ? "owner" : "checks"))?.stage, "game");
});

describe("a picture is covered", () => {
  const versions = (approvedModel: string) =>
    versionsOf(
      manifest({
        r1: [{ stage: "concept", files: ["concept.png"] }],
        r2: [{ stage: "concept", files: ["concept.png"] }],
        r3: [
          { stage: "concept", files: ["concept.png"] },
          { stage: "texture", files: ["textured.glb"], from: ["concept/r3/concept.png"] },
          {
            stage: "game",
            files: ["game.glb"],
            from: ["texture/r3/textured.glb"],
          },
        ].map((step) => (step.stage === approvedModel ? { ...step, state: "approved" as const } : step)),
        r4: [{ stage: "concept", files: ["concept.png"] }],
      }),
    );

  const approvedIn = (approvedModel: string) =>
    versions(approvedModel)
      .flatMap((version) => resultIn3d(version, ({ stage }) => (stage === "game" ? "owner" : "checks")) ?? [])
      .filter(({ record }) => record.state === "approved");

  test("by the 3D approval of its own or a newer version, and by none before it", () => {
    const covering = (round: string) =>
      coveringVersion(versions("game"), approvedIn("game"), { round, stage: "concept" });

    assert.deepEqual(["r1", "r2", "r3", "r4"].map(covering), [3, 3, 3, undefined]);
  });

  const lateIn = (undated: string[]) => {
    const made = manifest({
      r1: [
        { stage: "concept", files: ["concept.png"] },
        { stage: "game", files: ["game.glb"], from: ["concept/r1/concept.png"] },
        { stage: "final", files: ["final.png"], from: ["concept/r1/concept.png"] },
      ],
      r2: [{ stage: "shape", files: ["shape.glb"], from: ["final/r1/final.png"] }],
    });
    for (const stage of undated) delete made.rounds.r1?.stages[stage]?.run;
    return versionsOf(made);
  };

  for (const undated of [[], ["concept"], ["game"], ["concept", "game", "final"]])
    test(`only when it was drawn before the model, with no time on: ${undated.join(", ") || "none"}`, () => {
      const approved = [{ round: "r1", stage: "game" }];
      const at = (stage: string) => ({ round: "r1", stage });
      const covered = (stage: string) => [
        coveringVersion(lateIn(undated), approved, at(stage)),
        isCoveredInItsVersion(lateIn(undated), approved, at(stage)),
      ];
      assert.deepEqual(
        [covered("concept"), covered("final")],
        [
          [1, true],
          [undefined, false],
        ],
      );
    });

  test("not by an old approval of a model that a later one follows", () => {
    assert.equal(
      coveringVersion(versions("texture"), approvedIn("texture"), { round: "r3", stage: "concept" }),
      undefined,
    );
  });
});
